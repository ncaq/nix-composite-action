// アクションの入力を読む処理と、作業ディレクトリの用意です。
// `oidc-token-file`アクションも同じものを使います。

import { mkdtemp } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";

/**
 * 入力`mode`の値です。
 * `auto`は要る時だけ書き、
 * `always`はテストのために必ず書きます。
 * 何が要る時に当たるかは、それぞれのアクションの`action.yml`に書いています。
 */
export const modes = ["auto", "always"] as const;
export type Mode = (typeof modes)[number];

export function parseMode(value: string): Mode {
  const mode = modes.find((m) => m === (value === "" ? "auto" : value));
  if (mode == null) {
    throw new Error(`input 'mode' must be one of ${modes.join(", ")}, got '${value}'`);
  }
  return mode;
}

/** 入力`server-url`を読みます。URLとして不正なら設定の誤りなので、ステップを失敗させます。 */
export function parseServerUrl(value: string): URL {
  if (value === "") {
    throw new Error("input 'server-url' is required");
  }
  try {
    return new URL(value);
  } catch (err) {
    throw new Error(`input 'server-url' must be a URL, got '${value}'`, { cause: err } as const);
  }
}

/**
 * 作業ディレクトリを、予測できない一意な名前で新しく作ります。
 * 決まった名前だと、別のユーザが先に作ったディレクトリに置かれたファイルを、
 * 自分の書いたものとして読まされかねません。
 * netrcを書くアクションでは、そこに置かれた`nix.conf`を、
 * 信頼されたユーザの設定としてnix-daemonへ送らされることになります。
 * `mkdtemp`は新しいディレクトリを所有者だけが使える権限で作ります。
 * GitHub Actionsでは`RUNNER_TEMP`の下に作り、ランナーがジョブの終わりに消します。
 * `name`は何のためのディレクトリかを表す、名前の一部です。
 */
export async function makeWorkDir(name: string): Promise<string> {
  return mkdtemp(
    path.join(process.env["RUNNER_TEMP"] ?? os.tmpdir(), `nix-composite-action-${name}-`),
  );
}
