// main stepです。
// niks3-actionが`post-build-hook`でpushできるかを調べて出力します。
// できなければ、トークンのファイルを書いて環境変数で知らせ、書き直しの処理を起動します。

import { access, constants } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import type { Mode } from "../oidc-netrc/input.ts";
import { makeWorkDir, parseMode, parseServerUrl } from "../oidc-netrc/input.ts";
import type { IdToken, TokenRequest } from "../oidc-netrc/netrc.ts";
import {
  errorMessage,
  fetchCacheConfig,
  fetchToken,
  githubIssuer,
  writeTokenFile,
} from "../oidc-netrc/netrc.ts";
import type { NixClientTrust } from "../oidc-netrc/nix.ts";
import { nixConfigShow, queryNixClientTrust } from "../oidc-netrc/nix.ts";
import { startRefresher } from "../oidc-netrc/refresher.ts";
import {
  exportVariable,
  getInput,
  info,
  saveState,
  setOutput,
  setSecret,
  warning,
} from "../oidc-netrc/workflow-command.ts";

/**
 * nix-daemonがランナーのユーザを信頼しているかを調べます。
 * 調べられなければ、判定できない時と同じ扱いにして、警告に留めます。
 */
async function tryQueryNixClientTrust(): Promise<NixClientTrust> {
  try {
    return await queryNixClientTrust();
  } catch (err) {
    warning(`could not check whether the nix-daemon trusts the runner user: ${errorMessage(err)}`);
    return "unknown";
  }
}

/**
 * `trusted-users`の値に、ユーザの名前か`*`が並んでいるかを返します。
 * niks3-actionが`post-build-hook`を使うかを決める時の見方と同じで、
 * `@wheel`のようなグループの指定は見ません。
 */
export function listsTrustedUser(trustedUsers: string, username: string): boolean {
  const names = trustedUsers.split(/\s+/);
  return names.includes(username) || names.includes("*");
}

/**
 * niks3-actionがランナーのユーザを信頼されていると見るかを返します。
 * niks3-actionは、ストアに直接書けるか、
 * クライアントの設定の`trusted-users`にユーザの名前か`*`が並んでいる時に、信頼されていると見ます。
 * 調べられない時は、niks3-actionと同じく信頼されていないものとします。
 */
async function niks3ActionSeesTrustedUser(): Promise<boolean> {
  try {
    await access("/nix/store", constants.W_OK);
    return true;
  } catch {
    // 複数ユーザの構成では書けないので、`trusted-users`を見ます。
  }
  try {
    return listsTrustedUser(await nixConfigShow("trusted-users"), os.userInfo().username);
  } catch {
    return false;
  }
}

/**
 * niks3-actionが`post-build-hook`でpushできるかです。
 * `unknown`は、nix-daemonが信頼しているかを答えなくて判定できないことを表します。
 */
export const hookUses = ["usable", "unusable", "unknown"] as const;
export type HookUse = (typeof hookUses)[number];

/**
 * niks3-actionが`post-build-hook`でpushできるかを判定します。
 * nix-daemonの答えと、niks3-actionの見方の両方が要ります。
 *
 * - nix-daemonが信頼していなければ、niks3-actionが`post-build-hook`を設定しても無視されます
 * - niks3-actionが信頼されていないと見れば、nix-daemonが信頼していても、
 *   niks3-actionは`post-build-hook`を使わずに`/nix/store`の走査へ切り替えます。
 *   nix-daemonがグループの指定で信頼している時や、
 *   クライアントの設定がnix-daemonの設定と違う時に起きます
 *
 * どちらの時も、ジョブが自分でpushする必要があります。
 */
export function classifyHookUse(trust: NixClientTrust, seenAsTrusted: boolean): HookUse {
  if (trust === "untrusted" || !seenAsTrusted) {
    return "unusable";
  }
  return trust === "trusted" ? "usable" : "unknown";
}

/**
 * 出力`hook-usable`の値です。
 * 判定できない時は空にして、呼ぶ側がniks3-actionのpushを止めないようにします。
 */
export function hookUsableOutput(use: HookUse): string {
  switch (use) {
    case "usable":
      return "true";
    case "unusable":
      return "false";
    case "unknown":
      return "";
  }
}

/**
 * 出力`daemon-trusted`の値です。
 * nix-daemonは、信頼しないクライアントが送った`extra-trusted-public-keys`のような設定を無視して、
 * 接続のたびに警告を出します。
 * 呼ぶ側が、無視されると分かっている設定を送らないようにするために使います。
 * nix-daemonが答えない時は空にします。
 */
export function daemonTrustedOutput(trust: NixClientTrust): string {
  switch (trust) {
    case "trusted":
      return "true";
    case "untrusted":
      return "false";
    case "unknown":
      return "";
  }
}

/** トークンのファイルが要るかを判定して、理由をログに残します。 */
function needsTokenFile(trust: NixClientTrust, seenAsTrusted: boolean, mode: Mode): boolean {
  if (mode === "always") {
    return true;
  }
  switch (classifyHookUse(trust, seenAsTrusted)) {
    case "usable":
      info(
        "the nix-daemon trusts the runner user, so niks3-action can push through the " +
          "post-build-hook; a token file is not needed",
      );
      return false;
    case "unusable":
      info(
        (trust === "untrusted"
          ? "the nix-daemon does not trust the runner user, so it ignores the post-build-hook; "
          : "niks3-action does not take the runner user as trusted, " +
            "so it would scan the store instead of using the post-build-hook; ") +
          "preparing a token file for explicit pushes",
      );
      return true;
    case "unknown":
      warning(
        "could not tell whether the nix-daemon trusts the runner user; " +
          "leaving the push to niks3-action",
      );
      return false;
  }
}

/** OIDCトークンの発行元へのリクエストに要る値です。 */
type TokenEndpoint = Pick<TokenRequest, "requestUrl" | "requestToken">;

/**
 * OIDCトークンの発行元へのリクエストに要る値を、ランナーが渡す環境変数から集めます。
 * トークンが発行されないジョブはpushしないジョブなので、警告にはしません。
 * niks3-actionも同じ時にはpushせずに続けます。
 */
function tokenEndpointFromEnv(serverUrl: URL): TokenEndpoint | undefined {
  const requestUrl = process.env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  const requestToken = process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  if (requestUrl == null || requestUrl === "" || requestToken == null || requestToken === "") {
    info(
      "no OIDC token is available (the job lacks `id-token: write`, " +
        `or it is a pull request from a fork); this job cannot push to ${serverUrl.href}`,
    );
    return undefined;
  }
  return { requestUrl: new URL(requestUrl), requestToken } as const;
}

/**
 * サーバがOIDCトークンに要求するaudienceを取得します。
 * 取得できなければ、pushせずに続けられるように警告に留めます。
 */
async function tryFetchAudience(serverUrl: URL): Promise<string | undefined> {
  try {
    const audience = (await fetchCacheConfig(serverUrl)).oidcAudience;
    if (audience == null || audience === "") {
      warning(
        `${serverUrl.href} has no OIDC audience for the issuer ${githubIssuer.origin}; ` +
          "this job cannot push to it",
      );
      return undefined;
    }
    return audience;
  } catch (err) {
    warning(`${errorMessage(err)}; this job cannot push to ${serverUrl.href}`);
    return undefined;
  }
}

/**
 * 最初のOIDCトークンを取得します。
 * 再試行しても取得できなければ、pushせずに続けられるように警告に留めます。
 */
async function tryFetchToken(serverUrl: URL, request: TokenRequest): Promise<IdToken | undefined> {
  try {
    return await fetchToken(request);
  } catch (err) {
    warning(
      `could not fetch an OIDC token for ${serverUrl.href}: ${errorMessage(err)}; ` +
        "this job cannot push to it",
    );
    return undefined;
  }
}

export async function setup(): Promise<void> {
  await saveState("isPost", "true");

  const serverUrl = parseServerUrl(getInput("server-url"));
  const mode = parseMode(getInput("mode"));

  // 呼ぶ側がniks3-actionを呼ぶかと、pushを止めるかを決められるように、
  // トークンのファイルを書けるかに関わらず、先に出力します。
  const trust = await tryQueryNixClientTrust();
  const seenAsTrusted = await niks3ActionSeesTrustedUser();
  await setOutput("daemon-trusted", daemonTrustedOutput(trust));
  await setOutput("hook-usable", hookUsableOutput(classifyHookUse(trust, seenAsTrusted)));
  if (!needsTokenFile(trust, seenAsTrusted, mode)) {
    return;
  }

  // 発行されないトークンのためにサーバへ問い合わせないように、先に環境変数を見ます。
  const tokenEndpoint = tokenEndpointFromEnv(serverUrl);
  if (tokenEndpoint == null) {
    return;
  }
  const audience = await tryFetchAudience(serverUrl);
  if (audience == null) {
    return;
  }
  const tokenRequest = { ...tokenEndpoint, audience } as const satisfies TokenRequest;
  const idToken = await tryFetchToken(serverUrl, tokenRequest);
  if (idToken == null) {
    return;
  }
  const { token, expiresAt } = idToken;
  // 後続のステップでファイルの中身がログに出ても、トークンが平文で残らないようにします。
  // 更新処理は出力をログファイルに向けているので、書き直したトークンはここでしか伏せられません。
  setSecret(token);

  const workDir = await makeWorkDir("token-file");
  const tokenPath = path.join(workDir, "token");
  // 途中で失敗してもpost stepで後始末できるように、書く前に場所を記録します。
  await saveState("tokenPath", tokenPath);
  await writeTokenFile(tokenPath, token);
  info(`wrote the token file; the token expires at ${new Date(expiresAt).toISOString()}`);

  // `niks3`が読む環境変数です。以降のステップは引数を足さずに`niks3 push`を呼べます。
  await exportVariable("NIKS3_SERVER_URL", serverUrl.href);
  await exportVariable("NIKS3_AUTH_TOKEN_FILE", tokenPath);
  await setOutput("token-file", tokenPath);

  const logPath = path.join(workDir, "daemon.log");
  const pidPath = path.join(workDir, "daemon.pid");
  const pid = await startRefresher(logPath, {
    ...tokenRequest,
    sink: { kind: "token-file", tokenPath },
    expiresAt,
    pidPath,
  } as const);
  await saveState("daemonPid", String(pid));
  await saveState("daemonPidPath", pidPath);
  await saveState("daemonLog", logPath);
}
