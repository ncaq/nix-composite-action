import { Buffer } from "node:buffer";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import process from "node:process";
import { describe, expect, test } from "vitest";
import {
  basicCredential,
  classifyAnonymousRead,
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
  readNetrcFile,
  refreshDelay,
  refreshMarginMs,
  retry,
  untrustedSubstituterReason,
  writeNetrc,
  writeTokenFile,
} from "../oidc-netrc/netrc.ts";
import {
  makeJwt,
  requestUrl,
  respondJson,
  respondStatus,
  withServer,
  withTempDir,
} from "./helper.ts";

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

describe("retry", () => {
  const url = new URL("https://example.com/");

  /** 先頭から順に結果を返し、呼ばれた回数を数える関数を作ります。 */
  function sequence(results: readonly (number | Error)[]): {
    f: () => Promise<number>;
    calls: () => number;
  } {
    const called: number[] = [];
    return {
      f: () => {
        const result = results.at(called.length);
        called.push(called.length);
        return result instanceof Error || result == null
          ? Promise.reject(result ?? new Error("no more results"))
          : Promise.resolve(result);
      },
      calls: () => called.length,
    };
  }

  test("retries transient errors", async () => {
    const { f, calls } = sequence([new HttpError(url, 503), new Error("network"), 42]);
    expect(await retry(f, 3, 1)).toBe(42);
    expect(calls()).toBe(3);
  });

  test("gives up after the retries", async () => {
    const { f, calls } = sequence([new HttpError(url, 503), new HttpError(url, 502)]);
    await expect(retry(f, 1, 1)).rejects.toMatchObject({ status: 502 });
    expect(calls()).toBe(2);
  });

  test("does not retry client errors", async () => {
    const { f, calls } = sequence([new HttpError(url, 403), 42]);
    await expect(retry(f, 3, 1)).rejects.toMatchObject({ status: 403 });
    expect(calls()).toBe(1);
  });
});

describe("classifyAnonymousRead", () => {
  test("2xx means the cache serves reads without authentication", () => {
    expect(classifyAnonymousRead(200)).toBe("public");
    expect(classifyAnonymousRead(204)).toBe("public");
  });

  test("401 means the cache requires authentication", () => {
    expect(classifyAnonymousRead(401)).toBe("authenticated");
  });

  test("other statuses cannot tell", () => {
    expect(classifyAnonymousRead(403)).toBe("unknown");
    expect(classifyAnonymousRead(404)).toBe("unknown");
    expect(classifyAnonymousRead(502)).toBe("unknown");
    expect(classifyAnonymousRead(503)).toBe("unknown");
  });
});

describe("untrustedSubstituterReason", () => {
  /** URLの文字列から`URL`を作って判定します。 */
  function reason(server: string, substituter: string): string | undefined {
    return untrustedSubstituterReason(new URL(server), new URL(substituter));
  }

  test("allows an HTTPS substituter on the host of the server", () => {
    expect(reason("https://cache.example.com", "https://cache.example.com/")).toBeUndefined();
    expect(reason("https://Cache.Example.com:8443", "https://cache.example.com")).toBeUndefined();
  });

  test("rejects a substituter on another host", () => {
    expect(reason("https://cache.example.com", "https://evil.example.net")).toContain(
      "evil.example.net",
    );
  });

  test("rejects a substituter without HTTPS", () => {
    expect(reason("https://cache.example.com", "http://cache.example.com")).toContain("HTTPS");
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
      defaultUserConfFiles(
        { XDG_CONFIG_HOME: "/c", XDG_CONFIG_DIRS: "/d1:/d2" } as const,
        "/home/u",
      ),
    ).toBe("/c/nix/nix.conf:/d1/nix/nix.conf:/d2/nix/nix.conf");
  });

  test("falls back to the defaults", () => {
    expect(defaultUserConfFiles({}, "/home/u")).toBe(
      "/home/u/.config/nix/nix.conf:/etc/xdg/nix/nix.conf",
    );
  });
});

describe("fetchToken", () => {
  test("sends the request token and the audience", async () => {
    const token = makeJwt({ exp: 1700000000 });
    await withServer(
      (_req, res) => {
        respondJson(res, { value: token });
      },
      async (server) => {
        const result = await fetchToken({
          requestUrl: new URL("/token?api-version=2.0", server.url),
          requestToken: "request-token",
          audience: "https://cache.example.com",
        });
        expect(result).toEqual({ token, expiresAt: 1700000000 * 1000 });
        expect(server.requests.at(0)?.headers.authorization).toBe("Bearer request-token");
        const url = requestUrl(server, 0);
        expect(url.searchParams.get("api-version")).toBe("2.0");
        expect(url.searchParams.get("audience")).toBe("https://cache.example.com");
      },
    );
  });

  test("retries server errors", async () => {
    const token = makeJwt({ exp: 1700000000 });
    await withServer(
      (_req, res, requests) => {
        if (requests.length < 3) {
          respondStatus(res, 503);
          return;
        }
        respondJson(res, { value: token });
      },
      async (server) => {
        const result = await fetchToken(
          {
            requestUrl: new URL("/token", server.url),
            requestToken: "request-token",
            audience: "a",
          },
          3,
          1,
        );
        expect(result.token).toBe(token);
        expect(server.requests).toHaveLength(3);
      },
    );
  });

  test("throws HttpError on failure", async () => {
    await withServer(
      (_req, res) => {
        respondStatus(res, 403);
      },
      async (server) => {
        const promise = fetchToken({
          requestUrl: new URL("/token", server.url),
          requestToken: "request-token",
          audience: "a",
        });
        await expect(promise).rejects.toBeInstanceOf(HttpError);
        await expect(promise).rejects.toMatchObject({ status: 403 });
      },
    );
  });
});

describe("probe", () => {
  test("sends the token as the password of Basic auth", async () => {
    await withServer(
      (req, res) => {
        respondStatus(res, req.headers.authorization == null ? 401 : 200);
      },
      async (server) => {
        expect(await probe(server.url)).toBe(401);
        // 末尾に`/`の無いパスでも、その下の`nix-cache-info`を読みます。
        expect(await probe(new URL("/cache", server.url), "jwt")).toBe(200);
        expect(server.requests.map((req) => req.url)).toEqual([
          "/nix-cache-info",
          "/cache/nix-cache-info",
        ]);
        expect(server.requests.at(1)?.headers.authorization).toBe(
          `Basic ${Buffer.from("nix:jwt").toString("base64")}`,
        );
        expect(basicCredential("jwt")).toBe(Buffer.from("nix:jwt").toString("base64"));
      },
    );
  });
});

describe("fetchCacheConfig", () => {
  test("reads the substituter and the audience", async () => {
    await withServer(
      (_req, res) => {
        respondJson(res, {
          substituter_url: "https://cache.example.com",
          public_keys: [],
          oidc_audience: "https://cache.example.com",
        });
      },
      async (server) => {
        const config = await fetchCacheConfig(server.url);
        expect(config.substituterUrl?.href).toBe("https://cache.example.com/");
        expect(config.oidcAudience).toBe("https://cache.example.com");
        const url = requestUrl(server, 0);
        expect(url.pathname).toBe("/api/cache-config");
        expect(url.searchParams.get("issuer")).toBe("https://token.actions.githubusercontent.com");
      },
    );
  });

  test("retries server errors", async () => {
    await withServer(
      (_req, res, requests) => {
        if (requests.length < 3) {
          respondStatus(res, 503);
          return;
        }
        respondJson(res, { substituter_url: "https://cache.example.com" });
      },
      async (server) => {
        const config = await fetchCacheConfig(server.url, 3, 1);
        expect(config.substituterUrl?.href).toBe("https://cache.example.com/");
        expect(config.oidcAudience).toBeUndefined();
        expect(server.requests).toHaveLength(3);
      },
    );
  });

  test("rejects an invalid substituter URL without retrying", async () => {
    await withServer(
      (_req, res) => {
        respondJson(res, { substituter_url: "not a url" });
      },
      async (server) => {
        await expect(fetchCacheConfig(server.url, 3, 1)).rejects.toThrow("cache-config");
        expect(server.requests).toHaveLength(1);
      },
    );
  });

  test("does not retry client errors", async () => {
    await withServer(
      (_req, res) => {
        respondStatus(res, 404);
      },
      async (server) => {
        await expect(fetchCacheConfig(server.url, 3, 1)).rejects.toThrow("HTTP 404");
        expect(server.requests).toHaveLength(1);
      },
    );
  });
});

describe("readNetrcFile", () => {
  test("reads the netrc", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "netrc");
      await writeFile(file, "machine a login b password c\n");
      expect(await readNetrcFile(file)).toBe("machine a login b password c\n");
    });
  });

  test("treats a missing netrc as empty", async () => {
    await withTempDir(async (dir) => {
      expect(await readNetrcFile(path.join(dir, "netrc"))).toBe("");
    });
  });

  // rootはファイルの権限に関わらず読めるので、rootでは試せません。
  test.skipIf(process.getuid?.() === 0)("fails on an unreadable netrc", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "netrc");
      await writeFile(file, "machine a login b password c\n", { mode: 0o000 } as const);
      await expect(readNetrcFile(file)).rejects.toThrow(file);
    });
  });
});

describe("writeNetrc", () => {
  test("replaces the netrc readable only by the owner", async () => {
    await withTempDir(async (dir) => {
      const files = {
        host: "cache.example.com",
        basePath: path.join(dir, "netrc-base"),
        netrcPath: path.join(dir, "netrc"),
      } as const;
      await writeFile(files.basePath, "machine other login a password b\n");
      // 他のユーザが読める古いファイルがあっても、権限を絞って作り直します。
      await writeFile(files.netrcPath, "old\n", { mode: 0o644 } as const);

      await writeNetrc(files, "first");
      await writeNetrc(files, "second");

      expect(await readFile(files.netrcPath, "utf8")).toBe(
        "machine cache.example.com login nix password second\nmachine other login a password b\n",
      );
      expect((await stat(files.netrcPath)).mode & 0o777).toBe(0o600);
      expect((await readdir(dir)).toSorted()).toEqual(["netrc", "netrc-base"]);
    });
  });
});

describe("writeTokenFile", () => {
  test("replaces the token file readable only by the owner", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "token");
      // 他のユーザが読める古いファイルがあっても、権限を絞って作り直します。
      await writeFile(file, "old\n", { mode: 0o644 } as const);

      await writeTokenFile(file, "first");
      await writeTokenFile(file, "second");

      // `niks3`は末尾の空白を取り除いて読みます。
      expect(await readFile(file, "utf8")).toBe("second\n");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await readdir(dir)).toEqual(["token"]);
    });
  });
});
