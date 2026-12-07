// CIの`oidc-netrc`ジョブから`actions/github-script`で呼び出して、
// `oidc-netrc`アクションが書いたnetrcを検査します。
// github-scriptはランナーのNode.js 24で動くので、
// このファイルも型を取り除いてそのままimportされます。

import { readFile } from "node:fs/promises";
import process from "node:process";
import { decodeTokenPayload, fetchCacheConfig, getField } from "../../oidc-netrc/netrc.ts";
import { isTrustedNixClient, nixConfigShow, nixStoreInfo } from "../../oidc-netrc/nix.ts";
import { info } from "../../oidc-netrc/workflow-command.ts";
import { waitForRefresh } from "./wait-for-refresh.ts";

interface NetrcEntry {
  host: string;
  token: string;
}

/**
 * netrcの先頭の行を読みます。
 * アクションは自分の行を先頭に書くので、先頭だけを見れば十分です。
 */
async function readFirstEntry(netrcPath: string): Promise<NetrcEntry> {
  const firstLine = (await readFile(netrcPath, "utf8")).split("\n").at(0) ?? "";
  const [machine, host, login, user, password, token] = firstLine.split(" ");
  if (
    machine !== "machine" ||
    login !== "login" ||
    user !== "nix" ||
    password !== "password" ||
    host == null ||
    token == null
  ) {
    // トークンを含むので行の中身は出しません。
    throw new Error(`unexpected first entry of ${netrcPath}`);
  }
  return { host, token } as const;
}

/** Nixがアクションの書いたnetrcを使うように設定されていることを確かめて、そのパスを返します。 */
async function netrcPathInUse(): Promise<string> {
  const runnerTemp = process.env["RUNNER_TEMP"];
  if (runnerTemp == null || runnerTemp === "") {
    throw new Error("RUNNER_TEMP is not set");
  }
  const netrcPath = await nixConfigShow("netrc-file");
  if (!netrcPath.startsWith(`${runnerTemp}/`)) {
    throw new Error(`Nix does not use the netrc written by the action: ${netrcPath}`);
  }
  return netrcPath;
}

/**
 * netrcのホストとトークンのaudienceが、
 * サーバが案内するsubstituterとaudienceに合っていることを確かめます。
 * 確かめたsubstituterのURLを返します。
 */
async function checkEntry(serverUrl: URL, entry: NetrcEntry): Promise<URL> {
  const { substituterUrl, oidcAudience } = await fetchCacheConfig(serverUrl);
  if (substituterUrl == null || oidcAudience == null) {
    throw new Error(`${serverUrl.href} advertises no substituter or OIDC audience`);
  }
  const expectedHost = substituterUrl.hostname;
  if (entry.host !== expectedHost) {
    throw new Error(`the netrc entry is for ${entry.host} instead of ${expectedHost}`);
  }
  const audience = getField(decodeTokenPayload(entry.token), "aud");
  if (audience !== oidcAudience) {
    throw new Error(`unexpected audience of the token: ${String(audience)}`);
  }
  info(`the netrc has a token for ${entry.host} with the audience ${oidcAudience}`);
  return substituterUrl;
}

/**
 * `oidc-netrc`アクションが`serverUrl`に対して書いたnetrcを検査します。
 * 以下を確かめて、満たさなければ例外を投げます。
 *
 * - Nixのクライアントの設定が、書いたnetrcを指している
 * - nix-daemonがランナーのユーザを信頼している
 * - netrcのホストとトークンのaudienceが、サーバが案内するsubstituterとaudienceに合っている
 * - トークンを送っても、Nixがsubstituterを読める
 * - トークンが期限の前に書き直される
 *
 * nix-daemonが実際にnetrcで認証したことまでは確かめられません。
 * 検査に使うniks3-publicは匿名でも読めて、
 * readに認証を要求するniks3-privateはprivateリポジトリのトークンしか受け付けないためです。
 * nix-daemonは信頼したユーザから送られた`netrc-file`を受け入れるので、
 * クライアントの設定とnix-daemonの信頼の両方を確かめることで代わりとします。
 */
export async function checkNetrc(serverUrl: URL): Promise<void> {
  const netrcPath = await netrcPathInUse();
  if (!(await isTrustedNixClient())) {
    throw new Error("the nix-daemon does not trust the runner user, so it ignores the netrc");
  }
  const entry = await readFirstEntry(netrcPath);
  const substituterUrl = await checkEntry(serverUrl, entry);

  // niks3-publicは匿名でも読めるので、
  // これはトークンを送っても読み込みが壊れないことの確認です。
  info(JSON.stringify(await nixStoreInfo(substituterUrl)));

  await waitForRefresh(async () => (await readFirstEntry(netrcPath)).token, entry.token);
}
