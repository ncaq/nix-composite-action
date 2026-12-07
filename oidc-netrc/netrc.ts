// niks3サーバの設定とGitHubのOIDCトークンを取得して、Nixのnetrcを書きます。

import { Buffer } from "node:buffer";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";

/**
 * GitHub ActionsのOIDCの発行者です。
 * 発行者は文字列のまま照合されますが、
 * `href`は末尾に`/`を足すので、外へ渡す時は`origin`を使います。
 */
export const githubIssuer = new URL("https://token.actions.githubusercontent.com");

/**
 * トークンの期限のどれだけ前に取り直すかです。
 * GitHubのOIDCトークンは約5分で切れます。
 * 切れる直前に書き換えると、
 * 書き換えの前に読まれたトークンで始めたリクエストが、
 * サーバに届いた時には期限切れになっているかもしれません。
 * 取り直しに失敗しても再試行する時間を残すため、余裕を持って取り直します。
 */
export const refreshMarginMs = 120_000 as const;
/**
 * 取り直しの間隔の下限です。
 * 有効期間が想定より短いトークンでもサーバを叩き続けないようにします。
 */
export const minRefreshIntervalMs = 10_000 as const;
/** HTTPリクエスト1回あたりのタイムアウトです。 */
const requestTimeoutMs = 30_000 as const;

export class HttpError extends Error {
  readonly status: number;

  constructor(url: URL, status: number) {
    super(`${url.origin}${url.pathname} returned HTTP ${status}`);
    this.status = status;
  }
}

/**
 * 再試行しても結果が変わらないクライアントのエラーかを判定します。
 * 429はしばらく待てば通るので除きます。
 */
export function isClientError(err: unknown): boolean {
  return err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 429;
}

/**
 * `f`を実行して、失敗したら待つ時間を倍にしながら最大`retries`回再試行します。
 * サーバの起動待ちのような一時的な失敗のためのもので、
 * 再試行しても結果が変わらないクライアントのエラーは再試行しません。
 */
export async function retry<T>(f: () => Promise<T>, retries: number, delayMs: number): Promise<T> {
  try {
    return await f();
  } catch (err) {
    if (retries <= 0 || isClientError(err)) {
      throw err;
    }
    await setTimeout(delayMs);
    return retry(f, retries - 1, delayMs * 2);
  }
}

/** JSONのような外部から来た値から、指定したフィールドを取り出します。 */
export function getField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value == null) {
    return undefined;
  }
  return Object.entries(value).find(([k]) => k === key)?.[1];
}

export function getString(value: unknown, key: string): string | undefined {
  const field = getField(value, key);
  return typeof field === "string" ? field : undefined;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Node.jsのシステムエラーの`code`が`code`であるかを判定します。 */
export function hasErrorCode(err: unknown, code: string): boolean {
  return getField(err, "code") === code;
}

export interface CacheConfig {
  substituterUrl: URL | undefined;
  oidcAudience: string | undefined;
}

async function fetchCacheConfigOnce(url: URL): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) } as const);
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(url, res.status);
  }
  return res.json();
}

/**
 * cache-configの応答を読みます。
 * `substituter_url`がURLとして不正なら例外を投げます。
 * 応答が届いた後の決まった失敗なので、再試行の外で読みます。
 */
function parseCacheConfig(body: unknown): CacheConfig {
  const substituterUrl = getString(body, "substituter_url");
  return {
    substituterUrl:
      substituterUrl == null || substituterUrl === "" ? undefined : new URL(substituterUrl),
    oidcAudience: getString(body, "oidc_audience"),
  } as const;
}

/**
 * niks3サーバの`/api/cache-config`から、
 * substituterのURLとGitHub ActionsのOIDCトークンに要求するaudienceを取得します。
 * サーバの起動待ちのような一時的な失敗は再試行し、それでも失敗したら例外を投げます。
 */
export async function fetchCacheConfig(
  serverUrl: URL,
  retries = 3,
  retryBaseMs = 1000,
): Promise<CacheConfig> {
  const url = new URL("/api/cache-config", serverUrl);
  url.searchParams.set("issuer", githubIssuer.origin);
  try {
    return parseCacheConfig(await retry(() => fetchCacheConfigOnce(url), retries, retryBaseMs));
  } catch (err) {
    throw new Error(`could not fetch cache-config from ${serverUrl.href}: ${errorMessage(err)}`, {
      cause: err,
    } as const);
  }
}

/**
 * cache-configが案内するsubstituterへOIDCトークンを送ってはいけない理由を返します。
 * 送ってよければ`undefined`です。
 *
 * netrcはsubstituterのホストへトークンを送らせます。
 * cache-configの応答をそのまま信じると、
 * サーバの侵害や応答の改ざんで、トークンを別のホストへ送らされかねません。
 * HTTPSで`server-url`と同じホストに限れば、
 * niks3-actionがpushのためにトークンを送るのと同じ相手にしか渡りません。
 */
export function untrustedSubstituterReason(server: URL, substituter: URL): string | undefined {
  if (substituter.protocol !== "https:") {
    return `the substituter ${substituter.href} does not use HTTPS`;
  }
  if (substituter.hostname !== server.hostname) {
    return (
      `the substituter host ${substituter.hostname} ` +
      `differs from the server host ${server.hostname}`
    );
  }
  return undefined;
}

/**
 * NixがnetrcからBasic認証で送る値です。
 * niks3はユーザ名を無視して、パスワードをトークンとして扱います。
 */
export function basicCredential(token: string): string {
  return Buffer.from(`nix:${token}`).toString("base64");
}

/**
 * substituterの`nix-cache-info`を読んでHTTPのステータスを返します。
 * トークンを渡せばNixがnetrcから送るのと同じBasic認証で読みます。
 */
export async function probe(substituter: URL, token?: string): Promise<number> {
  // 末尾に`/`が無いと、相対URLの解決で最後のパスの要素が置き換わってしまいます。
  const base = substituter.href.endsWith("/") ? substituter.href : `${substituter.href}/`;
  const headers =
    token == null ? ({} as const) : ({ Authorization: `Basic ${basicCredential(token)}` } as const);
  const res = await fetch(new URL("nix-cache-info", base), {
    headers,
    signal: AbortSignal.timeout(requestTimeoutMs),
  } as const);
  await res.body?.cancel();
  return res.status;
}

/**
 * 匿名の読み込みの結果です。
 * `public`は認証なしで読め、`authenticated`は認証が要り、`unknown`は判定できません。
 */
export const anonymousReadResults = ["public", "authenticated", "unknown"] as const;
export type AnonymousReadResult = (typeof anonymousReadResults)[number];

/**
 * substituterの`nix-cache-info`を匿名で読んだ時のHTTPのステータスを分類します。
 * 5xxのようなサーバの不調は、認証が要るかどうかの判断材料になりません。
 */
export function classifyAnonymousRead(status: number): AnonymousReadResult {
  if (status >= 200 && status < 300) {
    return "public";
  }
  return status === 401 ? "authenticated" : "unknown";
}

/** GitHub ActionsのOIDCトークンを取得するのに要る値です。 */
export interface TokenRequest {
  /** `ACTIONS_ID_TOKEN_REQUEST_URL`です。 */
  requestUrl: URL;
  /** `ACTIONS_ID_TOKEN_REQUEST_TOKEN`です。 */
  requestToken: string;
  audience: string;
}

export interface IdToken {
  token: string;
  /** 期限のUNIX時間をミリ秒で表します。 */
  expiresAt: number;
}

/** JWTのペイロードを、署名を検査せずに取り出します。 */
export function decodeTokenPayload(token: string): unknown {
  return JSON.parse(Buffer.from(token.split(".").at(1) ?? "", "base64url").toString());
}

/** JWTのペイロードの`exp`を、ミリ秒のUNIX時間で返します。 */
export function decodeTokenExpiry(token: string): number {
  const exp = getField(decodeTokenPayload(token), "exp");
  if (typeof exp !== "number") {
    throw new Error("the OIDC token has no exp claim");
  }
  return exp * 1000;
}

/**
 * GitHub ActionsのOIDCトークンを取得します。
 * 発行元の一時的な失敗は`fetchCacheConfig`と同じく再試行します。
 */
export async function fetchToken(
  request: TokenRequest,
  retries = 3,
  retryBaseMs = 1000,
): Promise<IdToken> {
  return retry(() => fetchTokenOnce(request), retries, retryBaseMs);
}

async function fetchTokenOnce(request: TokenRequest): Promise<IdToken> {
  // 渡された`URL`を書き換えないように、複製してからクエリを足します。
  const url = new URL(request.requestUrl);
  url.searchParams.set("audience", request.audience);
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${request.requestToken}` },
    signal: AbortSignal.timeout(requestTimeoutMs),
  } as const);
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(url, res.status);
  }
  const body: unknown = await res.json();
  const token = getString(body, "value");
  if (token == null) {
    throw new Error("the OIDC token endpoint returned no token");
  }
  return { token, expiresAt: decodeTokenExpiry(token) } as const;
}

/** 次にトークンを取り直すまでの時間です。 */
export function refreshDelay(expiresAt: number, now: number): number {
  return Math.max(expiresAt - now - refreshMarginMs, minRefreshIntervalMs);
}

/**
 * netrcの中身を作ります。
 * niks3はBasic認証のパスワードをトークンとして扱い、ユーザ名は無視します。
 * curlは最初に一致した`machine`を使うので、
 * 引き継いだnetrcに同じホストがあってもこちらを優先させるため先頭に書きます。
 */
export function netrcContent(host: string, token: string, base: string): string {
  const separator = base === "" || base.endsWith("\n") ? "" : "\n";
  return `machine ${host} login nix password ${token}\n${base}${separator}`;
}

/** netrcを書く場所です。 */
export interface NetrcFiles {
  /** substituterのホスト名です。 */
  host: string;
  /** ランナーに元からあったnetrcの写しです。 */
  basePath: string;
  /** Nixに読ませるnetrcです。 */
  netrcPath: string;
}

/**
 * ランナーに元からあるnetrcを、引き継ぐために読みます。
 * 存在しなければ引き継ぐものが無いので空にします。
 * 存在するのに読めない時は、
 * このまま`netrc-file`を差し替えるとnix-daemonがジョブの間その認証情報を失うので、
 * 設定を直してもらうように例外を投げます。
 */
export async function readNetrcFile(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if (hasErrorCode(err, "ENOENT")) {
      return "";
    }
    throw new Error(
      `could not read the existing netrc ${file} to carry over its credentials ` +
        `(${errorMessage(err)}); ` +
        "make it readable by the runner user, or set `netrc-file` to a readable file",
      { cause: err } as const,
    );
  }
}

/**
 * 他のユーザに読まれないように、権限を絞って新しく作ります。
 * 同じ名前の古いファイルが残っていると作成時の権限が効かないので、先に消します。
 */
export async function writeFileExclusive(file: string, content: string): Promise<void> {
  await rm(file, { force: true } as const);
  await writeFile(file, content, { mode: 0o600, flag: "wx" } as const);
}

/**
 * netrcを書き換えます。
 * Nixに書きかけのファイルを読ませないように、
 * 一時ファイルに書いてからrenameで置き換えます。
 */
export async function writeNetrc(files: NetrcFiles, token: string): Promise<void> {
  const base = await readFile(files.basePath, "utf8");
  const tmp = `${files.netrcPath}.tmp`;
  await writeFileExclusive(tmp, netrcContent(files.host, token, base));
  await rename(tmp, files.netrcPath);
}

/**
 * トークンだけを書いたファイルを書き換えます。
 * `niks3`が`NIKS3_AUTH_TOKEN_FILE`で読む形で、末尾の空白は読む側が取り除きます。
 * 読む側に書きかけのファイルを読ませないように、
 * 一時ファイルに書いてからrenameで置き換えます。
 */
export async function writeTokenFile(file: string, token: string): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFileExclusive(tmp, `${token}\n`);
  await rename(tmp, file);
}

/** `NIX_USER_CONF_FILES`が無い時にNixが読むユーザの設定ファイルです。 */
export function defaultUserConfFiles(env: NodeJS.ProcessEnv, home: string): string {
  const configHome = env["XDG_CONFIG_HOME"] ?? path.join(home, ".config");
  const dirs = (env["XDG_CONFIG_DIRS"] ?? "/etc/xdg").split(":");
  return ([configHome, ...dirs] as const).map((dir) => path.join(dir, "nix", "nix.conf")).join(":");
}
