// トークンが切れる前に書き直し続けるバックグラウンドの処理です。
// 書く先はnetrcか、トークンだけを書いたファイルです。
// `oidc-token-file`アクションもこの処理を使います。

import { spawn } from "node:child_process";
import { open, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import process from "node:process";
import type { NetrcFiles, TokenRequest } from "./netrc.ts";
import {
  errorMessage,
  fetchToken,
  isClientError,
  refreshDelay,
  writeNetrc,
  writeTokenFile,
} from "./netrc.ts";
import { info } from "./workflow-command.ts";

/**
 * 更新処理として起動したことと、その設定を渡す環境変数です。
 * トークンを含むのでコマンドライン引数ではなく環境変数で渡します。
 */
export const refresherEnv = "NIX_COMPOSITE_ACTION_TOKEN_REFRESHER" as const;
/** 取り直しに失敗した時に再試行するまでの時間です。 */
const retryIntervalMs = 10_000 as const;
/**
 * トークンの発行元がクライアントのエラーを続けて返したら諦めて終了します。
 * ジョブが終わってリクエスト用のトークンが無効になった時に、
 * 何らかの理由でpost stepやランナーの後始末から漏れても、
 * いつまでも残り続けないようにするためです。
 */
const maxClientErrors = 5 as const;

/**
 * 取り直したトークンを書く先です。
 * `netrc`はNixに読ませるnetrcで、
 * `token-file`は`niks3`に読ませる、トークンだけを書いたファイルです。
 */
export type TokenSink =
  ({ kind: "netrc" } & NetrcFiles) | { kind: "token-file"; tokenPath: string };

/** 書く先にトークンを書きます。 */
export async function writeToken(sink: TokenSink, token: string): Promise<void> {
  switch (sink.kind) {
    case "netrc":
      await writeNetrc(sink, token);
      return;
    case "token-file":
      await writeTokenFile(sink.tokenPath, token);
      return;
  }
}

/** 更新処理に渡す設定です。 */
export interface RefresherConfig extends TokenRequest {
  sink: TokenSink;
  /** 最初に書いたトークンの期限です。 */
  expiresAt: number;
  /**
   * 更新処理が動いている間だけ存在する、自分のPIDを書いたファイルです。
   * 更新処理が先に終了した後で、
   * post stepが再利用されたPIDの無関係なプロセスを止めないようにするためのものです。
   */
  pidPath: string;
}

/** 環境変数で渡す時の`RefresherConfig`です。JSONで表せるように`URL`を文字列にします。 */
type SerializedRefresherConfig = Omit<RefresherConfig, "requestUrl"> & { requestUrl: string };

export function serializeRefresherConfig(config: RefresherConfig): string {
  return JSON.stringify({
    ...config,
    requestUrl: config.requestUrl.href,
  } as const satisfies SerializedRefresherConfig);
}

export function parseRefresherConfig(json: string): RefresherConfig {
  // 自分自身が起動時に渡した値なので、形は検査しません。
  const serialized = JSON.parse(json) as SerializedRefresherConfig;
  return { ...serialized, requestUrl: new URL(serialized.requestUrl) } as const;
}

/**
 * `oidc-netrc`アクションの入口のスクリプトをもう1つ起動して、更新処理として切り離して動かします。
 * 入口のスクリプトは`refresherEnv`があれば更新処理だけを行うので、
 * 他のアクションから起動する時もこの入口を使います。
 * 標準出力を引き継ぐとランナーがステップの終わりに出力の終わりを待ってしまうので、
 * 出力はログファイルに向けます。
 * 起動したプロセスのPIDを返します。
 */
export async function startRefresher(logPath: string, config: RefresherConfig): Promise<number> {
  const log = await open(logPath, "a", 0o600);
  try {
    // `stdio`は可変な配列の型を要求するので、このオブジェクトには`as const`を付けられません。
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "index.ts")] as const, {
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env: { ...process.env, [refresherEnv]: serializeRefresherConfig(config) },
    });
    child.unref();
    if (child.pid == null) {
      throw new Error("failed to start the token refresher");
    }
    info(`started the token refresher (pid ${child.pid})`);
    return child.pid;
  } finally {
    await log.close();
  }
}

/**
 * 更新処理として起動された時に、`refresherEnv`の値を受け取って書き直しを始めます。
 * 動いている間はPIDファイルを置いておきます。
 */
export async function runRefresher(configJson: string): Promise<void> {
  const config = parseRefresherConfig(configJson);
  await writeFile(config.pidPath, String(process.pid), { mode: 0o600 } as const);
  scheduleRefresh(config, refreshDelay(config.expiresAt, Date.now()), 0);
}

function log(message: string): void {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

/**
 * 次の取り直しを予約します。
 * 予約したタイマーが残っている間はプロセスが終わりません。
 */
function scheduleRefresh(config: RefresherConfig, delay: number, clientErrors: number): void {
  setTimeout(() => void refresh(config, clientErrors), delay);
}

/** トークンを取り直して書く先を書き換え、次の取り直しを予約します。 */
async function refresh(config: RefresherConfig, clientErrors: number): Promise<void> {
  try {
    // 失敗した時は`retryIntervalMs`の後に予約し直すので、ここでは再試行しません。
    const { token, expiresAt } = await fetchToken(config, 0);
    await writeToken(config.sink, token);
    log(`refreshed the token; it expires at ${new Date(expiresAt).toISOString()}`);
    scheduleRefresh(config, refreshDelay(expiresAt, Date.now()), 0);
  } catch (err) {
    log(`failed to refresh the token: ${errorMessage(err)}`);
    const errors = isClientError(err) ? clientErrors + 1 : clientErrors;
    if (errors >= maxClientErrors) {
      // 次を予約しなければタイマーが無くなってプロセスが終わります。
      // 終わった後に同じPIDが再利用されても止められないように、PIDファイルを先に消します。
      // 他の失敗は全てここで捕まえて再試行するので、自分から終了するのはこの経路だけです。
      log("giving up because the token endpoint keeps rejecting the request");
      await rm(config.pidPath, { force: true } as const);
      process.exitCode = 1;
      return;
    }
    scheduleRefresh(config, retryIntervalMs, errors);
  }
}
