// readに認証を要求するniks3サーバをNixのsubstituterとして読めるように、
// GitHubのOIDCトークンをパスワードにしたnetrcを書いて期限が切れる前に書き直し続けます。
//
// NixはHTTPの転送のたびにnetrcを読み直すので、
// ファイルを書き換えれば次のリクエストから新しいトークンが使われます。
//
// netrcは`/etc/nix/netrc`ではなく`RUNNER_TEMP`に書いて、
// `NIX_USER_CONF_FILES`に足したnix.confの`netrc-file`で指します。
// Nixのクライアントは設定ファイルで指定した設定をnix-daemonへ送り、
// nix-daemonは信頼されたユーザから送られた設定を受け入れるので、
// substituterから読むnix-daemonにも効きます。
// niks3-actionが`post-build-hook`を設定するのと同じ仕組みです。
// sudoが要らず、
// トークンがジョブの後に残らず、
// ランナーの既存のnetrcを書き換えずに済みます。
//
// ランナーのNode.js 24が型を取り除いてそのまま実行するので、
// ビルドせずにTypeScriptで書いています。
// 型を取り除くだけで済まない構文は`tsconfig.json`の`erasableSyntaxOnly`で禁止しています。
// アクションはリポジトリごと取得されるので、
// リポジトリのルートの`package.json`の`"type": "module"`によってESMとして実行されます。

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import type { CacheConfig, NetrcFiles, TokenRequest } from "./netrc.ts";
import {
  defaultUserConfFiles,
  errorMessage,
  fetchCacheConfig,
  fetchToken,
  githubIssuer,
  isClientError,
  probe,
  refreshDelay,
  writeFileExclusive,
  writeNetrc,
} from "./netrc.ts";
import {
  exportVariable,
  getInput,
  getState,
  group,
  info,
  saveState,
  setFailed,
  warning,
} from "./workflow-command.ts";

/**
 * バックグラウンドの更新処理として起動したことと、その設定を渡す環境変数です。
 * トークンを含むのでコマンドライン引数ではなく環境変数で渡します。
 */
const daemonEnv = "NIX_COMPOSITE_ACTION_NETRC_DAEMON";
/** 取り直しに失敗した時に再試行するまでの時間です。 */
const retryIntervalMs = 10 * 1000;
/**
 * トークンの発行元がクライアントのエラーを続けて返したら諦めて終了します。
 * ジョブが終わってリクエスト用のトークンが無効になった時に、
 * 何らかの理由でpost stepやランナーの後始末から漏れても、
 * いつまでも残り続けないようにするためです。
 */
const maxClientErrors = 5;

/** バックグラウンドの更新処理に渡す設定です。 */
interface DaemonConfig extends TokenRequest, NetrcFiles {
  /** 最初に書いたトークンの期限です。 */
  expiresAt: number;
}

// ---------------------------------------------------------------------------
// main step
// ---------------------------------------------------------------------------

async function setup(): Promise<void> {
  saveState("isPost", "true");

  const serverUrl = getInput("server-url");
  if (serverUrl === "") {
    throw new Error("input 'server-url' is required");
  }
  const mode = getInput("mode") || "auto";
  if (mode !== "auto" && mode !== "always") {
    throw new Error(`input 'mode' must be 'auto' or 'always', got '${mode}'`);
  }

  // niks3-actionも同じものを取得しますが、
  // netrcはniks3-actionがsubstituterを設定する前に用意したいので、
  // こちらでも取得します。
  let cacheConfig: CacheConfig;
  try {
    cacheConfig = await fetchCacheConfig(serverUrl);
  } catch (err) {
    warning(errorMessage(err));
    return;
  }
  const substituter = cacheConfig.substituterUrl;
  if (substituter == null || substituter === "") {
    info(`${serverUrl} advertises no substituter; nothing to authenticate`);
    return;
  }

  if (mode === "auto") {
    let status: number;
    try {
      status = await probe(substituter);
    } catch (err) {
      warning(
        `could not check whether ${substituter} requires authentication: ${errorMessage(err)}`,
      );
      return;
    }
    if (status !== 401) {
      info(
        `${substituter} serves reads without authentication (HTTP ${status}); ` +
          "netrc is not needed",
      );
      return;
    }
    info(`${substituter} requires authentication for reads`);
  }

  const requestUrl = process.env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  const requestToken = process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  if (requestUrl == null || requestUrl === "" || requestToken == null || requestToken === "") {
    warning(
      `${substituter} requires authentication for reads, but no OIDC token is available ` +
        "(the job lacks `id-token: write`, or it is a pull request from a fork); " +
        "Nix cannot read from this cache in this job",
    );
    return;
  }
  const audience = cacheConfig.oidcAudience;
  if (audience == null || audience === "") {
    warning(
      `${serverUrl} has no OIDC audience for the issuer ${githubIssuer}; ` +
        "Nix cannot read from this cache in this job",
    );
    return;
  }

  const workDir = path.join(
    process.env["RUNNER_TEMP"] ?? os.tmpdir(),
    "nix-composite-action-netrc",
  );
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });

  const files: NetrcFiles = {
    host: new URL(substituter).hostname,
    basePath: path.join(workDir, "netrc-base"),
    netrcPath: path.join(workDir, "netrc"),
  };
  // 途中で失敗してもpost stepで後始末できるように、書く前に場所を記録します。
  saveState("netrcPath", files.netrcPath);
  saveState("netrcBasePath", files.basePath);
  // `netrc-file`は1つしか指定できないので、
  // ランナーに元からあるnetrcの認証情報を失わないように引き継ぎます。
  writeFileExclusive(files.basePath, readExistingNetrc());

  const tokenRequest: TokenRequest = { requestUrl, requestToken, audience };

  // 後続のステップがsubstituterを読む前にnetrcを用意するため、
  // 最初の1回はこのステップの中で書きます。
  const { token, expiresAt } = await fetchToken(tokenRequest);
  writeNetrc(files, token);
  const expiry = new Date(expiresAt).toISOString();
  info(`wrote netrc for ${files.host}; the token expires at ${expiry}`);

  // 書いたトークンでsubstituterを読めることを確かめます。
  // 読めなくてもジョブの本来の目的はキャッシュ無しで続けられるので、警告に留めます。
  try {
    const status = await probe(substituter, token);
    if (status === 200) {
      info(`${substituter} accepted the token`);
    } else {
      warning(
        `${substituter} rejected the OIDC token with HTTP ${status}; ` +
          "Nix may not read from this cache",
      );
    }
  } catch (err) {
    warning(`could not check the OIDC token against ${substituter}: ${errorMessage(err)}`);
  }

  writeNixConf(workDir, files.netrcPath);
  const pid = startDaemon(workDir, { ...tokenRequest, ...files, expiresAt });

  saveState("daemonPid", String(pid));
  saveState("daemonLog", path.join(workDir, "daemon.log"));
}

/**
 * ランナーで有効な`netrc-file`の中身を返します。
 * 読めない時は引き継げないことを警告して空にします。
 */
function readExistingNetrc(): string {
  let file: string;
  try {
    file = execFileSync("nix", ["config", "show", "netrc-file"], {
      encoding: "utf8",
      timeout: 30 * 1000,
    }).trim();
  } catch (err) {
    warning(`could not get the current netrc-file from Nix: ${errorMessage(err)}`);
    return "";
  }
  if (file === "") {
    return "";
  }
  try {
    const content = fs.readFileSync(file, "utf8");
    info(`carrying over the credentials in ${file}`);
    return content;
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      warning(
        `could not read the existing netrc ${file} (${errorMessage(err)}); ` +
          "Nix does not use the credentials in it during this job",
      );
    }
    return "";
  }
}

/**
 * `netrc-file`を指すnix.confを書いて、以降のステップのNixに読ませます。
 * 既存の検索パスの前に足すので、ユーザの設定ファイルも引き続き読まれます。
 */
function writeNixConf(workDir: string, netrcPath: string): void {
  const confPath = path.join(workDir, "nix.conf");
  fs.writeFileSync(confPath, `netrc-file = ${netrcPath}\n`);
  const existing =
    process.env["NIX_USER_CONF_FILES"] ?? defaultUserConfFiles(process.env, os.homedir());
  exportVariable("NIX_USER_CONF_FILES", `${confPath}:${existing}`);
}

/**
 * トークンを取り直し続ける処理を、このスクリプト自身をもう1つ起動して切り離して動かします。
 * 標準出力を引き継ぐとランナーがステップの終わりに出力の終わりを待ってしまうので、
 * 出力はログファイルに向けます。
 */
function startDaemon(workDir: string, config: DaemonConfig): number {
  const logFd = fs.openSync(path.join(workDir, "daemon.log"), "a", 0o600);
  const child = spawn(process.execPath, [import.meta.filename], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, [daemonEnv]: JSON.stringify(config) },
  });
  fs.closeSync(logFd);
  child.unref();
  if (child.pid == null) {
    throw new Error("failed to start the netrc refresher");
  }
  info(`started the netrc refresher (pid ${child.pid})`);
  return child.pid;
}

// ---------------------------------------------------------------------------
// バックグラウンドの更新処理
// ---------------------------------------------------------------------------

function log(message: string): void {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

/**
 * 期限の前にトークンを取り直してnetrcを書き換え、次の取り直しを予約します。
 * 予約したタイマーが残っている間はプロセスが終わりません。
 */
function scheduleRefresh(config: DaemonConfig, delay: number, clientErrors: number): void {
  setTimeout(() => {
    fetchToken(config)
      .then(({ token, expiresAt }) => {
        writeNetrc(config, token);
        log(`refreshed the token; it expires at ${new Date(expiresAt).toISOString()}`);
        scheduleRefresh(config, refreshDelay(expiresAt, Date.now()), 0);
      })
      .catch((err: unknown) => {
        log(`failed to refresh the token: ${errorMessage(err)}`);
        const errors = isClientError(err) ? clientErrors + 1 : clientErrors;
        if (errors >= maxClientErrors) {
          // 次を予約しなければタイマーが無くなってプロセスが終わります。
          log("giving up because the token endpoint keeps rejecting the request");
          process.exitCode = 1;
          return;
        }
        scheduleRefresh(config, retryIntervalMs, errors);
      });
  }, delay);
}

// ---------------------------------------------------------------------------
// post step
// ---------------------------------------------------------------------------

/**
 * バックグラウンドの更新処理を止めて、netrcを消します。
 * このアクションはniks3-actionより先にsetupするので、
 * post stepは逆順でniks3-actionの後に動き、
 * niks3-actionがアップロードの完了を待っている間もnetrcは有効なままです。
 */
function post(): void {
  const pid = Number.parseInt(getState("daemonPid"), 10);
  if (pid > 0) {
    try {
      process.kill(pid, "SIGTERM");
      info(`stopped the netrc refresher (pid ${pid})`);
    } catch {
      warning(`the netrc refresher (pid ${pid}) had already exited`);
    }
  }

  const logPath = getState("daemonLog");
  if (logPath !== "") {
    try {
      const content = fs.readFileSync(logPath, "utf8");
      group("netrc refresher log", () => process.stdout.write(content));
    } catch (err) {
      warning(`could not read the netrc refresher log: ${errorMessage(err)}`);
    }
  }

  // RUNNER_TEMPはランナーがジョブの終わりに空にしますが、
  // 期限切れでもトークンや引き継いだ認証情報の写しを置いたままにする理由は無いので消します。
  [getState("netrcPath"), getState("netrcBasePath")]
    .filter((file) => file !== "")
    .forEach((file) => fs.rmSync(file, { force: true }));
}

// ---------------------------------------------------------------------------

const daemonConfigJson = process.env[daemonEnv];
if (daemonConfigJson != null && daemonConfigJson !== "") {
  delete process.env[daemonEnv];
  // 自分自身が起動時に渡した値なので、検査せずにそのまま使います。
  const config = JSON.parse(daemonConfigJson) as DaemonConfig;
  scheduleRefresh(config, refreshDelay(config.expiresAt, Date.now()), 0);
} else if (getState("isPost") === "true") {
  try {
    post();
  } catch (err) {
    // post stepの失敗でジョブを落とす必要は無いので警告に留めます。
    warning(`post step failed: ${errorMessage(err)}`);
  }
} else {
  try {
    await setup();
  } catch (err) {
    setFailed(errorMessage(err));
  }
}
