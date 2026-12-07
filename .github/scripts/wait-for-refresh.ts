// OIDCトークンを書き直し続けるアクションの検査で共通に使う、書き直しを待つ処理です。

import { setTimeout } from "node:timers/promises";
import { decodeTokenExpiry } from "../../oidc-netrc/netrc.ts";
import { info } from "../../oidc-netrc/workflow-command.ts";

/** 書き直しを確かめる間隔です。 */
const pollIntervalMs = 10_000 as const;
/**
 * 書き直しを待つ回数です。
 * GitHubのOIDCトークンは約5分で切れて、その2分前に書き直されるので、
 * 約3分で書き直されるはずですが、余裕を持って10分待ちます。
 */
const maxPolls = 60 as const;

/**
 * `readToken`が返すトークンが`token`から書き直されるまで待って、期限の前に書き直されたことを確かめます。
 * 前の確認の結果を見てから次を待つので、直列に繰り返します。
 * 書き直された後のトークンを返します。
 */
export async function waitForRefresh(
  readToken: () => Promise<string>,
  token: string,
  polls: number = maxPolls,
): Promise<string> {
  if (polls <= 0) {
    throw new Error("the token was not refreshed");
  }
  await setTimeout(pollIntervalMs);
  const refreshed = await readToken();
  if (refreshed === token) {
    return waitForRefresh(readToken, token, polls - 1);
  }
  const now = Date.now();
  const expiresAt = decodeTokenExpiry(token);
  const refreshedAt = new Date(now).toISOString();
  const oldExpiry = new Date(expiresAt).toISOString();
  const newExpiry = new Date(decodeTokenExpiry(refreshed)).toISOString();
  info(`The token was refreshed at ${refreshedAt}: expiry ${oldExpiry} -> ${newExpiry}`);
  if (now >= expiresAt) {
    throw new Error("the token was refreshed only after it expired");
  }
  return refreshed;
}
