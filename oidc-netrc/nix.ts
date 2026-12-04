// Nixのコマンドを実行して、ランナーのNixの状態を調べます。

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Nixのコマンド1回あたりのタイムアウトです。 */
const nixCommandTimeoutMs = 30 * 1000;

async function nix(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("nix", args, {
    encoding: "utf8",
    timeout: nixCommandTimeoutMs,
  });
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
export async function nixStoreInfo(store?: string): Promise<unknown> {
  const storeArgs = store == null ? [] : ["--store", store];
  return JSON.parse(await nix(["store", "info", "--json", ...storeArgs]));
}
