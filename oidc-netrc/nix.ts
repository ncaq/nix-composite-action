// Nixのコマンドを実行して、ランナーのNixの状態を調べます。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getField } from "./netrc.ts";

const execFileAsync = promisify(execFile);

/** Nixのコマンド1回あたりのタイムアウトです。 */
const nixCommandTimeoutMs = 30_000 as const;

async function nix(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("nix", args, {
    encoding: "utf8",
    timeout: nixCommandTimeoutMs,
  } as const);
  return stdout;
}

/** 有効な設定の値を返します。 */
export async function nixConfigShow(name: string): Promise<string> {
  return (await nix(["config", "show", name] as const)).trim();
}

/**
 * ストアの情報を`nix store info --json`で返します。
 * `store`を省略するとnix-daemonのストアです。
 */
export async function nixStoreInfo(store?: URL): Promise<unknown> {
  const storeArgs = store == null ? ([] as const) : (["--store", store.href] as const);
  return JSON.parse(await nix(["store", "info", "--json", ...storeArgs] as const));
}

/**
 * nix-daemonがこのユーザを信頼しているかの答えです。
 * `unknown`は、ストアの情報に答えが無くて判定できないことを表します。
 */
export const nixClientTrusts = ["trusted", "untrusted", "unknown"] as const;
export type NixClientTrust = (typeof nixClientTrusts)[number];

/** `nix store info --json`の出力から、nix-daemonがこのユーザを信頼しているかを読みます。 */
export function classifyNixClientTrust(storeInfo: unknown): NixClientTrust {
  const trusted = getField(storeInfo, "trusted");
  // 古いNixは真偽値ではなく数値で出力します。
  if (trusted === true || trusted === 1) {
    return "trusted";
  }
  if (trusted === false || trusted === 0) {
    return "untrusted";
  }
  return "unknown";
}

/**
 * nix-daemonがこのユーザを信頼しているかを返します。
 * 判定はnix-daemon自身の答えに従うので、`trusted-users`のグループの指定なども反映されます。
 * niks3-actionはnix-daemonに尋ねずに、ストアに直接書けるかと、
 * クライアントの設定の`trusted-users`に並ぶユーザの名前と`*`だけを見るので、
 * この答えと食い違うことがあります。
 * 食い違いの扱いは`oidc-token-file/setup.ts`に書いています。
 */
export async function queryNixClientTrust(): Promise<NixClientTrust> {
  return classifyNixClientTrust(await nixStoreInfo());
}

/**
 * nix-daemonがこのユーザを信頼していると分かった時だけ真を返します。
 * nix-daemonは信頼したユーザから送られた設定しか受け入れないので、
 * 信頼されていなければ`netrc-file`はnix-daemonに効きません。
 */
export async function isTrustedNixClient(): Promise<boolean> {
  return (await queryNixClientTrust()) === "trusted";
}
