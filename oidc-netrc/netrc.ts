// niks3サーバの設定とGitHubのOIDCトークンを取得して、Nixのnetrcを書きます。

import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import * as path from "node:path";

/** GitHub ActionsのOIDCの発行者です。 */
export const githubIssuer = "https://token.actions.githubusercontent.com";

/**
 * トークンの期限のどれだけ前に取り直すかです。
 * GitHubのOIDCトークンは約5分で切れます。
 * 切れる直前に書き換えると、
 * 書き換えの前に読まれたトークンで始めたリクエストが、
 * サーバに届いた時には期限切れになっているかもしれません。
 * 取り直しに失敗しても再試行する時間を残すため、余裕を持って取り直します。
 */
export const refreshMarginMs = 120 * 1000;
/**
 * 取り直しの間隔の下限です。
 * 有効期間が想定より短いトークンでもサーバを叩き続けないようにします。
 */
export const minRefreshIntervalMs = 10 * 1000;
/** HTTPリクエスト1回あたりのタイムアウトです。 */
const requestTimeoutMs = 30 * 1000;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface CacheConfig {
  substituterUrl: string | undefined;
  oidcAudience: string | undefined;
}

/**
 * niks3サーバの`/api/cache-config`から、
 * substituterのURLとGitHub ActionsのOIDCトークンに要求するaudienceを取得します。
 * サーバの起動待ちのような一時的な失敗は再試行し、それでも失敗したら例外を投げます。
 */
export async function fetchCacheConfig(
  serverUrl: string,
  retries = 3,
  retryBaseMs = 1000,
): Promise<CacheConfig> {
  const url = new URL("/api/cache-config", serverUrl);
  url.searchParams.set("issuer", githubIssuer);

  const attempts = Array.from({ length: retries + 1 }, (_, attempt) => attempt);
  let lastError: unknown;
  // 再試行は前の試行の結果を見てから直列に行います。
  for (const attempt of attempts) {
    if (attempt > 0) {
      await sleep(retryBaseMs * 2 ** (attempt - 1));
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
      if (res.ok) {
        const body: unknown = await res.json();
        return {
          substituterUrl: getString(body, "substituter_url"),
          oidcAudience: getString(body, "oidc_audience"),
        };
      }
      await res.body?.cancel();
      lastError = new HttpError(url, res.status);
    } catch (err) {
      lastError = err;
    }
    if (isClientError(lastError)) {
      break;
    }
  }
  throw new Error(`could not fetch cache-config from ${serverUrl}: ${errorMessage(lastError)}`, {
    cause: lastError,
  });
}

/**
 * substituterの`nix-cache-info`を読んでHTTPのステータスを返します。
 * トークンを渡せばNixがnetrcから送るのと同じBasic認証で読みます。
 */
export async function probe(substituter: string, token?: string): Promise<number> {
  const base = substituter.endsWith("/") ? substituter : `${substituter}/`;
  const headers: Record<string, string> =
    token == null
      ? {}
      : { Authorization: `Basic ${Buffer.from(`nix:${token}`).toString("base64")}` };
  const res = await fetch(new URL("nix-cache-info", base), {
    headers,
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  await res.body?.cancel();
  return res.status;
}

/** GitHub ActionsのOIDCトークンを取得するのに要る値です。 */
export interface TokenRequest {
  /** `ACTIONS_ID_TOKEN_REQUEST_URL`です。 */
  requestUrl: string;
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

export async function fetchToken(request: TokenRequest): Promise<IdToken> {
  const url = new URL(request.requestUrl);
  url.searchParams.set("audience", request.audience);
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${request.requestToken}` },
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(url, res.status);
  }
  const body: unknown = await res.json();
  const token = getString(body, "value");
  if (token == null) {
    throw new Error("the OIDC token endpoint returned no token");
  }
  return { token, expiresAt: decodeTokenExpiry(token) };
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
 * 他のユーザに読まれないように、権限を絞って新しく作ります。
 * 同じ名前の古いファイルが残っていると作成時の権限が効かないので、先に消します。
 */
export function writeFileExclusive(file: string, content: string): void {
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, content, { mode: 0o600, flag: "wx" });
}

/**
 * netrcを書き換えます。
 * Nixに書きかけのファイルを読ませないように、
 * 一時ファイルに書いてからrenameで置き換えます。
 */
export function writeNetrc(files: NetrcFiles, token: string): void {
  const base = fs.readFileSync(files.basePath, "utf8");
  const tmp = `${files.netrcPath}.tmp`;
  writeFileExclusive(tmp, netrcContent(files.host, token, base));
  fs.renameSync(tmp, files.netrcPath);
}

/** `NIX_USER_CONF_FILES`が無い時にNixが読むユーザの設定ファイルです。 */
export function defaultUserConfFiles(env: NodeJS.ProcessEnv, home: string): string {
  const configHome = env["XDG_CONFIG_HOME"] ?? path.join(home, ".config");
  const dirs = (env["XDG_CONFIG_DIRS"] ?? "/etc/xdg").split(":");
  return [configHome, ...dirs].map((dir) => path.join(dir, "nix", "nix.conf")).join(":");
}
