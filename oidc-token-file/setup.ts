// main stepです。
// nix-daemonがランナーのユーザを信頼しているかを調べて出力します。
// 信頼していなければ、トークンのファイルを書いて環境変数で知らせ、書き直しの処理を起動します。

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
import { queryNixClientTrust } from "../oidc-netrc/nix.ts";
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
 * 出力`trusted`の値です。
 * 判定できない時は空にして、呼ぶ側がniks3-actionのpushを止めないようにします。
 */
export function trustedOutput(trust: NixClientTrust): string {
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
function needsTokenFile(trust: NixClientTrust, mode: Mode): boolean {
  if (mode === "always") {
    return true;
  }
  switch (trust) {
    case "trusted":
      info(
        "the nix-daemon trusts the runner user, so niks3-action can push through the " +
          "post-build-hook; a token file is not needed",
      );
      return false;
    case "untrusted":
      info(
        "the nix-daemon does not trust the runner user, so it ignores the post-build-hook; " +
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

  // 呼ぶ側がniks3-actionのpushを止めるかを決められるように、
  // トークンのファイルを書けるかに関わらず、先に出力します。
  const trust = await tryQueryNixClientTrust();
  await setOutput("trusted", trustedOutput(trust));
  if (!needsTokenFile(trust, mode)) {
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
