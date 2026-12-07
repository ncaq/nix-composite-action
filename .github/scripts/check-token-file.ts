// CIの`oidc-token-file`ジョブから`actions/github-script`で呼び出して、
// `oidc-token-file`アクションが書いたトークンのファイルを検査します。
// github-scriptはランナーのNode.js 24で動くので、
// このファイルも型を取り除いてそのままimportされます。

import { readFile, stat } from "node:fs/promises";
import process from "node:process";
import { decodeTokenPayload, fetchCacheConfig, getField } from "../../oidc-netrc/netrc.ts";
import { info } from "../../oidc-netrc/workflow-command.ts";
import { waitForRefresh } from "./wait-for-refresh.ts";

/** アクションが以降のステップへ渡した、トークンのファイルのパスを返します。 */
function tokenPathInUse(serverUrl: URL): string {
  const runnerTemp = process.env["RUNNER_TEMP"];
  if (runnerTemp == null || runnerTemp === "") {
    throw new Error("RUNNER_TEMP is not set");
  }
  const tokenPath = process.env["NIKS3_AUTH_TOKEN_FILE"] ?? "";
  if (!tokenPath.startsWith(`${runnerTemp}/`)) {
    throw new Error(`NIKS3_AUTH_TOKEN_FILE is not the file written by the action: ${tokenPath}`);
  }
  const exported = process.env["NIKS3_SERVER_URL"] ?? "";
  if (exported !== serverUrl.href) {
    throw new Error(`NIKS3_SERVER_URL is ${exported} instead of ${serverUrl.href}`);
  }
  return tokenPath;
}

/** `niks3`が読むのと同じく、末尾の空白を取り除いてトークンを読みます。 */
async function readToken(tokenPath: string): Promise<string> {
  return (await readFile(tokenPath, "utf8")).trim();
}

/** トークンのaudienceが、サーバが案内するaudienceに合っていることを確かめます。 */
async function checkAudience(serverUrl: URL, token: string): Promise<void> {
  const { oidcAudience } = await fetchCacheConfig(serverUrl);
  if (oidcAudience == null) {
    throw new Error(`${serverUrl.href} advertises no OIDC audience`);
  }
  const audience = getField(decodeTokenPayload(token), "aud");
  if (audience !== oidcAudience) {
    throw new Error(`unexpected audience of the token: ${String(audience)}`);
  }
  info(`the token file has a token with the audience ${oidcAudience}`);
}

/**
 * `oidc-token-file`アクションが`serverUrl`に対して書いたトークンのファイルを検査します。
 * 以下を確かめて、満たさなければ例外を投げます。
 *
 * - `niks3`が読む環境変数が、書いたファイルとサーバを指している
 * - ファイルを読めるのが所有者だけである
 * - トークンのaudienceが、サーバが案内するaudienceに合っている
 * - トークンが期限の前に書き直される
 *
 * 書き直された後のトークンで実際にpushできることは、
 * ワークフローの後続のステップが`niks3 push`を呼んで確かめます。
 */
export async function checkTokenFile(serverUrl: URL): Promise<void> {
  const tokenPath = tokenPathInUse(serverUrl);
  const mode = (await stat(tokenPath)).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`the token file is readable by others: mode ${mode.toString(8)}`);
  }
  const token = await readToken(tokenPath);
  await checkAudience(serverUrl, token);

  await waitForRefresh(() => readToken(tokenPath), token);
}
