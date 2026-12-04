// GitHub Actionsのワークフローコマンドとファイルコマンドを扱います。
//
// ランナーはJavaScript actionに`@actions/core`のようなライブラリを提供しないため、
// 使うには依存ごとバンドルしたファイルをコミットする必要があります。
// 使う機能はわずかなので、
// バンドルせずにランナーのNode.jsで直接実行できるように、ここで直接書きます。

import { appendFile } from "node:fs/promises";
import process from "node:process";

/** ワークフローコマンドの値に含められない文字をエスケープします。 */
export function escapeData(message: string): string {
  return message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function info(message: string): void {
  process.stdout.write(`${message}\n`);
}

export function warning(message: string): void {
  process.stdout.write(`::warning::${escapeData(message)}\n`);
}

/** エラーを出力して、ステップを失敗させます。 */
export function setFailed(message: string): void {
  process.stdout.write(`::error::${escapeData(message)}\n`);
  process.exitCode = 1;
}

/** ログの折り畳み表示の中に`content`を出力します。 */
export function group(title: string, content: string): void {
  info(`::group::${escapeData(title)}`);
  process.stdout.write(content);
  info("::endgroup::");
}

/**
 * `GITHUB_ENV`や`GITHUB_STATE`のようなファイルコマンドに1行の値を追記します。
 * 改行を含む値は区切り文字を使う別の書式が必要なので受け付けません。
 */
export async function appendFileCommand(
  envName: string,
  name: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const file = env[envName];
  if (file == null || file === "") {
    throw new Error(`${envName} is not set`);
  }
  if (/[\r\n]/.test(value)) {
    throw new Error(`value of ${name} must not contain a newline`);
  }
  await appendFile(file, `${name}=${value}\n`);
}

/** 後続のステップに環境変数を設定します。 */
export async function exportVariable(name: string, value: string): Promise<void> {
  await appendFileCommand("GITHUB_ENV", name, value);
}

/** post stepに`STATE_`付きの環境変数として渡す値を保存します。 */
export async function saveState(name: string, value: string): Promise<void> {
  await appendFileCommand("GITHUB_STATE", name, value);
}

export function getState(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return env[`STATE_${name}`] ?? "";
}

/**
 * アクションの入力を取得します。
 * 入力は名前を大文字にした`INPUT_`付きの環境変数で渡され、ハイフンはそのまま残ります。
 */
export function getInput(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}
