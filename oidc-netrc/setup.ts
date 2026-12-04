// main stepです。
// 認証が要るsubstituterのために、netrcを書いてNixに読ませ、書き直しの処理を起動します。

import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import type { CacheConfig, IdToken, NetrcFiles, TokenRequest } from "./netrc.ts";
import {
  classifyAnonymousRead,
  defaultUserConfFiles,
  errorMessage,
  fetchCacheConfig,
  fetchToken,
  githubIssuer,
  probe,
  writeFileExclusive,
  writeNetrc,
} from "./netrc.ts";
import { nixConfigShow } from "./nix.ts";
import { startRefresher } from "./refresher.ts";
import { exportVariable, getInput, info, saveState, warning } from "./workflow-command.ts";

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

/**
 * niks3-actionも同じものを取得しますが、
 * netrcはniks3-actionがsubstituterを設定する前に用意したいので、
 * こちらでも取得します。
 * 取得できなければ、キャッシュ無しで続けられるように警告に留めます。
 */
async function tryFetchCacheConfig(serverUrl: string): Promise<CacheConfig | undefined> {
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
async function requiresAuthentication(substituter: string, mode: Mode): Promise<boolean> {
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
  serverUrl: string,
  substituter: string,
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
      `${serverUrl} has no OIDC audience for the issuer ${githubIssuer}; ` +
        "Nix cannot read from this cache in this job",
    );
    return undefined;
  }
  return { requestUrl, requestToken, audience };
}

/**
 * 最初のOIDCトークンを取得します。
 * 再試行しても取得できなければ、
 * 他の分岐と同じくキャッシュ無しで続けられるように警告に留めます。
 */
async function tryFetchToken(
  substituter: string,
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
 * 読めない時は引き継げないことを警告して空にします。
 */
async function readExistingNetrc(): Promise<string> {
  const file = await nixConfigShow("netrc-file").catch((err: unknown) => {
    warning(`could not get the current netrc-file from Nix: ${errorMessage(err)}`);
    return "";
  });
  if (file === "") {
    return "";
  }
  try {
    const content = await readFile(file, "utf8");
    info(`carrying over the credentials in ${file}`);
    return content;
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      warning(
        `could not read the existing netrc ${file} (${errorMessage(err)}); ` +
          "Nix does not use the credentials in it during this job",
      );
    }
    return "";
  }
}

/**
 * netrcを書く場所を作業ディレクトリに用意して、
 * ランナーに元からあるnetrcの写しを書きます。
 * `netrc-file`は1つしか指定できないので、元の認証情報を失わないように引き継ぐためです。
 */
async function prepareNetrcFiles(workDir: string, substituter: string): Promise<NetrcFiles> {
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const files: NetrcFiles = {
    host: new URL(substituter).hostname,
    basePath: path.join(workDir, "netrc-base"),
    netrcPath: path.join(workDir, "netrc"),
  };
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
async function checkToken(substituter: string, token: string): Promise<void> {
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

  const serverUrl = getInput("server-url");
  if (serverUrl === "") {
    throw new Error("input 'server-url' is required");
  }
  const mode = parseMode(getInput("mode"));

  const cacheConfig = await tryFetchCacheConfig(serverUrl);
  if (cacheConfig == null) {
    return;
  }
  const substituter = cacheConfig.substituterUrl;
  if (substituter == null || substituter === "") {
    info(`${serverUrl} advertises no substituter; nothing to authenticate`);
    return;
  }
  if (!(await requiresAuthentication(substituter, mode))) {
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

  const workDir = path.join(
    process.env["RUNNER_TEMP"] ?? os.tmpdir(),
    "nix-composite-action-netrc",
  );
  const files = await prepareNetrcFiles(workDir, substituter);
  await writeNetrc(files, token);
  info(`wrote netrc for ${files.host}; the token expires at ${new Date(expiresAt).toISOString()}`);
  await checkToken(substituter, token);

  await writeNixConf(workDir, files.netrcPath);
  const logPath = path.join(workDir, "daemon.log");
  const pid = await startRefresher(logPath, { ...tokenRequest, ...files, expiresAt });
  await saveState("daemonPid", String(pid));
  await saveState("daemonLog", logPath);
}
