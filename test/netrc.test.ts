import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  decodeTokenExpiry,
  decodeTokenPayload,
  defaultUserConfFiles,
  fetchCacheConfig,
  fetchToken,
  HttpError,
  isClientError,
  minRefreshIntervalMs,
  netrcContent,
  probe,
  refreshDelay,
  refreshMarginMs,
  writeNetrc,
} from "../oidc-netrc/netrc.ts";

/** 署名は検査しないので、ペイロードだけ意味のあるJWTを作ります。 */
function makeJwt(payload: object): string {
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.signature`;
}

interface Server {
  url: string;
  requests: http.IncomingMessage[];
  close: () => Promise<void>;
}

/** テスト用のHTTPサーバを立てます。受けたリクエストを記録します。 */
async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Server> {
  const requests: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err == null ? resolve() : reject(err))),
      ),
  };
}

function requestUrl(server: Server, index: number): URL {
  return new URL(server.requests.at(index)?.url ?? "", server.url);
}

describe("isClientError", () => {
  test("4xx except 429 is a client error", () => {
    const url = new URL("https://example.com/token");
    expect(isClientError(new HttpError(url, 401))).toBe(true);
    expect(isClientError(new HttpError(url, 404))).toBe(true);
    expect(isClientError(new HttpError(url, 429))).toBe(false);
    expect(isClientError(new HttpError(url, 503))).toBe(false);
    expect(isClientError(new Error("network"))).toBe(false);
  });
});

describe("decodeTokenPayload", () => {
  test("returns the payload without checking the signature", () => {
    expect(decodeTokenPayload(makeJwt({ aud: "a", exp: 1 }))).toEqual({ aud: "a", exp: 1 });
  });
});

describe("decodeTokenExpiry", () => {
  test("returns exp in milliseconds", () => {
    expect(decodeTokenExpiry(makeJwt({ exp: 1700000000 }))).toBe(1700000000 * 1000);
  });

  test("throws without exp", () => {
    expect(() => decodeTokenExpiry(makeJwt({ aud: "a" }))).toThrow("no exp claim");
  });
});

describe("refreshDelay", () => {
  test("refreshes before the margin", () => {
    const now = 1_000_000;
    expect(refreshDelay(now + 300_000, now)).toBe(300_000 - refreshMarginMs);
  });

  test("does not go below the minimum interval", () => {
    const now = 1_000_000;
    expect(refreshDelay(now + 1000, now)).toBe(minRefreshIntervalMs);
    expect(refreshDelay(now - 1000, now)).toBe(minRefreshIntervalMs);
  });
});

describe("netrcContent", () => {
  test("puts the entry before the carried over netrc", () => {
    expect(netrcContent("cache.example.com", "jwt", "machine other login a password b\n")).toBe(
      "machine cache.example.com login nix password jwt\nmachine other login a password b\n",
    );
  });

  test("terminates the carried over netrc with a newline", () => {
    expect(netrcContent("h", "t", "machine other login a password b")).toBe(
      "machine h login nix password t\nmachine other login a password b\n",
    );
    expect(netrcContent("h", "t", "")).toBe("machine h login nix password t\n");
  });
});

describe("defaultUserConfFiles", () => {
  test("uses XDG directories", () => {
    expect(
      defaultUserConfFiles({ XDG_CONFIG_HOME: "/c", XDG_CONFIG_DIRS: "/d1:/d2" }, "/home/u"),
    ).toBe("/c/nix/nix.conf:/d1/nix/nix.conf:/d2/nix/nix.conf");
  });

  test("falls back to the defaults", () => {
    expect(defaultUserConfFiles({}, "/home/u")).toBe(
      "/home/u/.config/nix/nix.conf:/etc/xdg/nix/nix.conf",
    );
  });
});

describe("with a server", () => {
  let server: Server | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  test("fetchToken sends the request token and the audience", async () => {
    const token = makeJwt({ exp: 1700000000 });
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: token }));
    });
    const result = await fetchToken({
      requestUrl: `${server.url}/token?api-version=2.0`,
      requestToken: "request-token",
      audience: "https://cache.example.com",
    });
    expect(result).toEqual({ token, expiresAt: 1700000000 * 1000 });
    expect(server.requests.at(0)?.headers.authorization).toBe("Bearer request-token");
    const url = requestUrl(server, 0);
    expect(url.searchParams.get("api-version")).toBe("2.0");
    expect(url.searchParams.get("audience")).toBe("https://cache.example.com");
  });

  test("fetchToken throws HttpError on failure", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(403);
      res.end();
    });
    const promise = fetchToken({
      requestUrl: `${server.url}/token`,
      requestToken: "request-token",
      audience: "a",
    });
    await expect(promise).rejects.toBeInstanceOf(HttpError);
    await expect(promise).rejects.toMatchObject({ status: 403 });
  });

  test("probe sends the token as the password of Basic auth", async () => {
    server = await startServer((req, res) => {
      res.writeHead(req.headers.authorization == null ? 401 : 200);
      res.end();
    });
    expect(await probe(server.url)).toBe(401);
    expect(await probe(`${server.url}/`, "jwt")).toBe(200);
    expect(server.requests.map((req) => req.url)).toEqual(["/nix-cache-info", "/nix-cache-info"]);
    expect(server.requests.at(1)?.headers.authorization).toBe(
      `Basic ${Buffer.from("nix:jwt").toString("base64")}`,
    );
  });

  test("fetchCacheConfig reads the substituter and the audience", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          substituter_url: "https://cache.example.com",
          public_keys: [],
          oidc_audience: "https://cache.example.com",
        }),
      );
    });
    expect(await fetchCacheConfig(server.url)).toEqual({
      substituterUrl: "https://cache.example.com",
      oidcAudience: "https://cache.example.com",
    });
    const url = requestUrl(server, 0);
    expect(url.pathname).toBe("/api/cache-config");
    expect(url.searchParams.get("issuer")).toBe("https://token.actions.githubusercontent.com");
  });

  test("fetchCacheConfig retries server errors", async () => {
    server = await startServer((_req, res) => {
      if (server != null && server.requests.length < 3) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ substituter_url: "https://cache.example.com" }));
    });
    expect(await fetchCacheConfig(server.url, 3, 1)).toEqual({
      substituterUrl: "https://cache.example.com",
      oidcAudience: undefined,
    });
    expect(server.requests).toHaveLength(3);
  });

  test("fetchCacheConfig does not retry client errors", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await expect(fetchCacheConfig(server.url, 3, 1)).rejects.toThrow("HTTP 404");
    expect(server.requests).toHaveLength(1);
  });
});

describe("writeNetrc", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "oidc-netrc-test-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("replaces the netrc readable only by the owner", () => {
    const files = {
      host: "cache.example.com",
      basePath: path.join(dir, "netrc-base"),
      netrcPath: path.join(dir, "netrc"),
    };
    fs.writeFileSync(files.basePath, "machine other login a password b\n");
    // 他のユーザが読める古いファイルがあっても、権限を絞って作り直します。
    fs.writeFileSync(files.netrcPath, "old\n", { mode: 0o644 });

    writeNetrc(files, "first");
    writeNetrc(files, "second");

    expect(fs.readFileSync(files.netrcPath, "utf8")).toBe(
      "machine cache.example.com login nix password second\nmachine other login a password b\n",
    );
    expect(fs.statSync(files.netrcPath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).toSorted()).toEqual(["netrc", "netrc-base"]);
  });
});
