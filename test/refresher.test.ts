import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import type { RefresherConfig } from "../oidc-netrc/refresher.ts";
import {
  parseRefresherConfig,
  serializeRefresherConfig,
  writeToken,
} from "../oidc-netrc/refresher.ts";
import { withTempDir } from "./helper.ts";

describe("writeToken", () => {
  test("writes the netrc for the netrc sink", async () => {
    await withTempDir(async (dir) => {
      const sink = {
        kind: "netrc",
        host: "cache.example.com",
        basePath: path.join(dir, "netrc-base"),
        netrcPath: path.join(dir, "netrc"),
      } as const;
      await writeFile(sink.basePath, "");

      await writeToken(sink, "token");

      expect(await readFile(sink.netrcPath, "utf8")).toBe(
        "machine cache.example.com login nix password token\n",
      );
    });
  });

  test("writes only the token for the token file sink", async () => {
    await withTempDir(async (dir) => {
      const sink = { kind: "token-file", tokenPath: path.join(dir, "token") } as const;

      await writeToken(sink, "token");

      expect(await readFile(sink.tokenPath, "utf8")).toBe("token\n");
    });
  });
});

describe("serializeRefresherConfig", () => {
  // 更新処理は別のプロセスなので、設定は環境変数の文字列を通して渡ります。
  test("round-trips the config through the environment variable", () => {
    const config = {
      requestUrl: new URL("https://token.example.com/request?api-version=1"),
      requestToken: "request-token",
      audience: "https://cache.example.com",
      sink: { kind: "token-file", tokenPath: "/tmp/work/token" },
      expiresAt: 1_700_000_000_000,
      pidPath: "/tmp/work/daemon.pid",
    } as const satisfies RefresherConfig;

    expect(parseRefresherConfig(serializeRefresherConfig(config))).toEqual(config);
  });
});
