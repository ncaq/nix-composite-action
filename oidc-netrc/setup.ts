// main stepです。
// 認証が要るsubstituterのために、netrcを書いてNixに読ませ、書き直しの処理を起動します。

import { mkdtemp, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import type { CacheConfig, IdToken, NetrcFiles, TokenRequest } from "./netrc.ts";
import {
  basicCredential,
  classifyAnonymousRead,
  defaultUserConfFiles,
  errorMessage,
  fetchCacheConfig,
  fetchToken,
  githubIssuer,
  probe,
  readNetrcFile,
  untrustedSubstituterReason,
  writeFileExclusive,
  writeNetrc,
} from "./netrc.ts";
import { isTrustedNixClient, nixConfigShow } from "./nix.ts";
import { startRefresher } from "./refresher.ts";
import {
  exportVariable,
  getInput,
  info,
  saveState,
  setSecret,
  warning,
} from "./workflow-command.ts";

/**
 * 入力`mode`の値です。
 * `auto`は匿名の読み込みが拒否される時だけnetrcを書き、
 * `always`はテストのために必ず書きます。
 */
const modes = ["auto", "always"] as const;
type Mode = (typeof modes)[number];

function parseMode(value: string): Mode {
  const mode = modes.find((m) => m === (value === "" ? "auto" : value));
  if (mode == null) {
    throw new Error(`input 'mode' must be one of ${modes.join(", ")}, got '${value}'`);
  }
  return mode;
}

/** 入力`server-url`を読みます。URLとして不正なら設定の誤りなので、ステップを失敗させます。 */
function parseServerUrl(value: string): URL {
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
 * niks3-actionも同じものを取得しますが、
 * netrcはniks3-actionがsubstituterを設定する前に用意したいので、
 * こちらでも取得します。
 * 取得できなければ、キャッシュ無しで続けられるように警告に留めます。
 */
async function tryFetchCacheConfig(serverUrl: URL): Promise<CacheConfig | undefined> {
  try {
    return await fetchCacheConfig(serverUrl);
  } catch (err) {
    warning(errorMessage(err));
    return undefined;
  }
}

/**
 * substituterを読むのに認証が要るかを判定します。
 * サーバの不調などで判定できない時は、
 * netrcを書いても読めないので書かずに、読めないかもしれないことを警告します。
 */
async function requiresAuthentication(substituter: URL, mode: Mode): Promise<boolean> {
  if (mode === "always") {
    return true;
  }
  try {
    const status = await probe(substituter);
    switch (classifyAnonymousRead(status)) {
      case "authenticated":
        info(`${substituter} requires authentication for reads`);
        return true;
      case "public":
        info(
          `${substituter} serves reads without authentication (HTTP ${status}); ` +
            "netrc is not needed",
        );
        return false;
      case "unknown":
        warning(
          `could not check whether ${substituter} requires authentication ` +
            `because it returned HTTP ${status}; Nix may not read from this cache`,
        );
        return false;
    }
  } catch (err) {
    warning(`could not check whether ${substituter} requires authentication: ${errorMessage(err)}`);
    return false;
  }
}

/**
 * OIDCトークンを取得するのに要る値を集めます。
 * 足りなければNixがこのキャッシュを読めないことを警告します。
 */
function tokenRequestFromEnv(
  serverUrl: URL,
  substituter: URL,
  audience: string | undefined,
): TokenRequest | undefined {
  const requestUrl = process.env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  const requestToken = process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  if (requestUrl == null || requestUrl === "" || requestToken == null || requestToken === "") {
    warning(
      `${substituter} requires authentication for reads, but no OIDC token is available ` +
        "(the job lacks `id-token: write`, or it is a pull request from a fork); " +
        "Nix cannot read from this cache in this job",
    );
    return undefined;
  }
  if (audience == null || audience === "") {
    warning(
      `${serverUrl.href} has no OIDC audience for the issuer ${githubIssuer.origin}; ` +
        "Nix cannot read from this cache in this job",
    );
    return undefined;
  }
  return { requestUrl: new URL(requestUrl), requestToken, audience } as const;
}

/**
 * 最初のOIDCトークンを取得します。
 * 再試行しても取得できなければ、
 * 他の分岐と同じくキャッシュ無しで続けられるように警告に留めます。
 */
async function tryFetchToken(
  substituter: URL,
  request: TokenRequest,
): Promise<IdToken | undefined> {
  try {
    return await fetchToken(request);
  } catch (err) {
    warning(
      `could not fetch an OIDC token for ${substituter}: ${errorMessage(err)}; ` +
        "Nix cannot read from this cache in this job",
    );
    return undefined;
  }
}

/**
 * ランナーで有効な`netrc-file`の中身を返します。
 * どのnetrcが有効かを調べられない時や、有効なnetrcを読めない時は、
 * 引き継ぐべき認証情報を失わないように例外を投げてステップを失敗させます。
 * セルフホステッドランナーなら設定を直せるので、黙って続けるより失敗させます。
 */
async function readExistingNetrc(): Promise<string> {
  const file = await nixConfigShow("netrc-file");
  if (file === "") {
    return "";
  }
  const content = await readNetrcFile(file);
  if (content !== "") {
    info(`carrying over the credentials in ${file}`);
  }
  return content;
}

/**
 * 作業ディレクトリを、予測できない一意な名前で新しく作ります。
 * 決まった名前だと、別のユーザが先に作ったディレクトリに置かれた`nix.conf`を、
 * 信頼されたユーザの設定としてnix-daemonへ送らされかねません。
 * `mkdtemp`は新しいディレクトリを所有者だけが使える権限で作ります。
 * GitHub Actionsでは`RUNNER_TEMP`の下に作り、ランナーがジョブの終わりに消します。
 */
async function makeWorkDir(): Promise<string> {
  return mkdtemp(
    path.join(process.env["RUNNER_TEMP"] ?? os.tmpdir(), "nix-composite-action-netrc-"),
  );
}

/**
 * netrcを書く場所を作業ディレクトリに用意して、
 * ランナーに元からあるnetrcの写しを書きます。
 * `netrc-file`は1つしか指定できないので、元の認証情報を失わないように引き継ぐためです。
 */
async function prepareNetrcFiles(workDir: string, substituter: URL): Promise<NetrcFiles> {
  const files = {
    host: substituter.hostname,
    basePath: path.join(workDir, "netrc-base"),
    netrcPath: path.join(workDir, "netrc"),
  } as const satisfies NetrcFiles;
  // 途中で失敗してもpost stepで後始末できるように、書く前に場所を記録します。
  await saveState("netrcPath", files.netrcPath);
  await saveState("netrcBasePath", files.basePath);
  await writeFileExclusive(files.basePath, await readExistingNetrc());
  return files;
}

/**
 * 書いたトークンでsubstituterを読めることを確かめます。
 * 読めなくてもジョブの本来の目的はキャッシュ無しで続けられるので、警告に留めます。
 */
async function checkToken(substituter: URL, token: string): Promise<void> {
  try {
    const status = await probe(substituter, token);
    if (status === 200) {
      info(`${substituter} accepted the token`);
      return;
    }
    warning(
      `${substituter} rejected the OIDC token with HTTP ${status}; ` +
        "Nix may not read from this cache",
    );
  } catch (err) {
    warning(`could not check the OIDC token against ${substituter}: ${errorMessage(err)}`);
  }
}

/**
 * nix-daemonがnetrcを使えるかを確かめます。
 * `checkToken`はこのアクション自身のリクエストで確かめるだけなので、
 * nix-daemonがランナーのユーザを信頼していなければ、
 * トークンが受け入れられてもnix-daemonはこのnetrcを使わずキャッシュを読めません。
 * niks3-actionが`trusted-users`を調べて警告するのと同じ趣旨です。
 * クライアントとして直接読む`nix copy --from`などには効くので、netrcは書いたまま警告に留めます。
 */
async function checkTrustedNixClient(): Promise<void> {
  try {
    if (!(await isTrustedNixClient())) {
      warning(
        "the nix-daemon does not trust the runner user, so it ignores the netrc; " +
          "add the runner user to `trusted-users` to read from this cache through the nix-daemon",
      );
    }
  } catch (err) {
    warning(`could not check whether the nix-daemon trusts the runner user: ${errorMessage(err)}`);
  }
}

/**
 * `netrc-file`を指すnix.confを書いて、以降のステップのNixに読ませます。
 * 既存の検索パスの前に足すので、ユーザの設定ファイルも引き続き読まれます。
 */
async function writeNixConf(workDir: string, netrcPath: string): Promise<void> {
  const confPath = path.join(workDir, "nix.conf");
  await writeFile(confPath, `netrc-file = ${netrcPath}\n`);
  const existing =
    process.env["NIX_USER_CONF_FILES"] ?? defaultUserConfFiles(process.env, os.homedir());
  await exportVariable("NIX_USER_CONF_FILES", `${confPath}:${existing}`);
}

export async function setup(): Promise<void> {
  await saveState("isPost", "true");

  const serverUrl = parseServerUrl(getInput("server-url"));
  const mode = parseMode(getInput("mode"));

  const cacheConfig = await tryFetchCacheConfig(serverUrl);
  if (cacheConfig == null) {
    return;
  }
  const substituter = cacheConfig.substituterUrl;
  if (substituter == null) {
    info(`${serverUrl.href} advertises no substituter; nothing to authenticate`);
    return;
  }
  if (!(await requiresAuthentication(substituter, mode))) {
    return;
  }
  const untrustedReason = untrustedSubstituterReason(serverUrl, substituter);
  if (untrustedReason != null) {
    warning(
      `not sending an OIDC token because ${untrustedReason}; ` +
        "Nix cannot read from this cache in this job",
    );
    return;
  }
  const tokenRequest = tokenRequestFromEnv(serverUrl, substituter, cacheConfig.oidcAudience);
  if (tokenRequest == null) {
    return;
  }

  // 後続のステップがsubstituterを読む前にnetrcを用意するため、
  // 最初の1回はこのステップの中で取得して書きます。
  const idToken = await tryFetchToken(substituter, tokenRequest);
  if (idToken == null) {
    return;
  }
  const { token, expiresAt } = idToken;
  // 後続のステップでnetrcの中身や、
  // curlの詳細なログのBasic認証の値がログに出ても、トークンが平文で残らないようにします。
  // 更新処理は出力をログファイルに向けているので、書き直したトークンはここでしか伏せられません。
  setSecret(token);
  setSecret(basicCredential(token));

  const workDir = await makeWorkDir();
  const files = await prepareNetrcFiles(workDir, substituter);
  await writeNetrc(files, token);
  info(`wrote netrc for ${files.host}; the token expires at ${new Date(expiresAt).toISOString()}`);
  await checkToken(substituter, token);
  await checkTrustedNixClient();

  await writeNixConf(workDir, files.netrcPath);
  const logPath = path.join(workDir, "daemon.log");
  const pidPath = path.join(workDir, "daemon.pid");
  const pid = await startRefresher(logPath, {
    ...tokenRequest,
    ...files,
    expiresAt,
    pidPath,
  } as const);
  await saveState("daemonPid", String(pid));
  await saveState("daemonPidPath", pidPath);
  await saveState("daemonLog", logPath);
}
