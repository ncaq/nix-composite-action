// CIの`oidc-netrc`ジョブから`actions/github-script`で呼び出して、
// `oidc-netrc`アクションが書いたnetrcを検査します。
// github-scriptはランナーのNode.js 24で動くので、
// このファイルも型を取り除いてそのままimportされます。

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import {
  decodeTokenExpiry,
  decodeTokenPayload,
  fetchCacheConfig,
  getField,
} from "../../oidc-netrc/netrc.ts";
import { info } from "../../oidc-netrc/workflow-command.ts";

/** 書き直しを確かめる間隔です。 */
const pollIntervalMs = 10 * 1000;
/**
 * 書き直しを待つ回数です。
 * GitHubのOIDCトークンは約5分で切れて、その2分前に書き直されるので、
 * 約3分で書き直されるはずですが、余裕を持って10分待ちます。
 */
const maxPolls = 60;

interface NetrcEntry {
  host: string;
  token: string;
}

/**
 * netrcの先頭の行を読みます。
 * アクションは自分の行を先頭に書くので、先頭だけを見れば十分です。
 */
function readFirstEntry(netrcPath: string): NetrcEntry {
  const firstLine = fs.readFileSync(netrcPath, "utf8").split("\n").at(0) ?? "";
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
  return { host, token };
}

/**
 * `oidc-netrc`アクションが`serverUrl`に対して書いたnetrcを検査します。
 * 以下を確かめて、満たさなければ例外を投げます。
 *
 * - Nixが書いたnetrcを使っている
 * - netrcのホストとトークンのaudienceが、サーバが案内するsubstituterとaudienceに合っている
 * - Nixがそのnetrcでsubstituterを読める
 * - トークンが期限の前に書き直される
 */
export async function checkNetrc(serverUrl: string): Promise<void> {
  const runnerTemp = process.env["RUNNER_TEMP"];
  if (runnerTemp == null || runnerTemp === "") {
    throw new Error("RUNNER_TEMP is not set");
  }
  const netrcPath = execFileSync("nix", ["config", "show", "netrc-file"], {
    encoding: "utf8",
  }).trim();
  if (!netrcPath.startsWith(`${runnerTemp}/`)) {
    throw new Error(`Nix does not use the netrc written by the action: ${netrcPath}`);
  }

  const { substituterUrl, oidcAudience } = await fetchCacheConfig(serverUrl);
  if (substituterUrl == null || oidcAudience == null) {
    throw new Error(`${serverUrl} advertises no substituter or OIDC audience`);
  }

  const { host, token } = readFirstEntry(netrcPath);
  const expectedHost = new URL(substituterUrl).hostname;
  if (host !== expectedHost) {
    throw new Error(`the netrc entry is for ${host} instead of ${expectedHost}`);
  }
  const audience = getField(decodeTokenPayload(token), "aud");
  if (audience !== oidcAudience) {
    throw new Error(`unexpected audience of the token: ${String(audience)}`);
  }
  info(`${netrcPath} has a token for ${host} with the audience ${oidcAudience}`);

  // 同じnetrcを使ってNixがsubstituterを読めることも確かめます。
  execFileSync("nix", ["store", "info", "--store", substituterUrl], { stdio: "inherit" });

  const expiresAt = decodeTokenExpiry(token);
  const polls = Array.from({ length: maxPolls }, (_, poll) => poll);
  // 書き直されるまで直列に待ちます。
  for (const _poll of polls) {
    await setTimeout(pollIntervalMs);
    const refreshed = readFirstEntry(netrcPath).token;
    if (refreshed !== token) {
      const now = Date.now();
      const oldExpiry = new Date(expiresAt).toISOString();
      const newExpiry = new Date(decodeTokenExpiry(refreshed)).toISOString();
      info(
        `The token was refreshed at ${new Date(now).toISOString()}: ` +
          `expiry ${oldExpiry} -> ${newExpiry}`,
      );
      if (now >= expiresAt) {
        throw new Error("the token was refreshed only after it expired");
      }
      return;
    }
  }
  throw new Error("the token was not refreshed");
}
