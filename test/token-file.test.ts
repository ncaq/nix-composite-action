import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import type * as http from "node:http";
import * as path from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { hasErrorCode } from "../oidc-netrc/netrc.ts";
import { post } from "../oidc-token-file/post.ts";
import { setup, trustedOutput } from "../oidc-token-file/setup.ts";
import type { TestServer } from "./helper.ts";
import { makeJwt, requestUrl, respondJson, withServer, withTempDir } from "./helper.ts";

describe("trustedOutput", () => {
  test("tells whether the nix-daemon trusts the runner user", () => {
    expect(trustedOutput("trusted")).toBe("true");
    expect(trustedOutput("untrusted")).toBe("false");
  });

  // 呼ぶ側は`false`の時だけniks3-actionのpushを止めます。
  test("is empty when the trust could not be determined", () => {
    expect(trustedOutput("unknown")).toBe("");
  });
});

/** サーバがOIDCトークンに要求するaudienceです。 */
const audience = "https://cache.example.com" as const;
/** ランナーがトークンの発行元へのリクエストに使わせるトークンです。 */
const requestToken = "request-token" as const;

/** 5分後に切れるOIDCトークンを作ります。 */
function makeIdToken(): string {
  return makeJwt({ aud: audience, exp: Math.floor(Date.now() / 1000) + 300 } as const);
}

/** niks3サーバの`/api/cache-config`と、OIDCトークンの発行元の代わりをします。 */
function respond(token: string) {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    if (req.url?.startsWith("/api/cache-config") === true) {
      respondJson(res, {
        substituter_url: "https://cache.example.com",
        oidc_audience: audience,
      } as const);
      return;
    }
    respondJson(res, { value: token } as const);
  };
}

/** ランナーがステップへ渡すファイルコマンドのファイルです。 */
interface CommandFiles {
  output: string;
  env: string;
  state: string;
}

/**
 * `nix store info --json`に`storeInfo`を答える代わりの`nix`を置いて、
 * ランナーがステップへ渡す環境変数を用意します。
 */
async function prepareRunner(dir: string, storeInfo: object): Promise<CommandFiles> {
  const bin = path.join(dir, "bin");
  const nix = path.join(bin, "nix");
  await mkdir(bin);
  await writeFile(nix, `#!/bin/sh\necho '${JSON.stringify(storeInfo)}'\n`);
  await chmod(nix, 0o755);
  const files = {
    output: path.join(dir, "output"),
    env: path.join(dir, "env"),
    state: path.join(dir, "state"),
  } as const satisfies CommandFiles;
  await Promise.all(Object.values(files).map((file) => writeFile(file, "")));
  vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
  vi.stubEnv("RUNNER_TEMP", dir);
  vi.stubEnv("GITHUB_OUTPUT", files.output);
  vi.stubEnv("GITHUB_ENV", files.env);
  vi.stubEnv("GITHUB_STATE", files.state);
  return files;
}

/** OIDCトークンが発行されるジョブの環境変数と、アクションの入力を用意します。 */
function stubJob(server: TestServer, withIdToken: boolean): void {
  vi.stubEnv("INPUT_SERVER-URL", server.url.href);
  vi.stubEnv("INPUT_MODE", "auto");
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", withIdToken ? new URL("/token", server.url).href : "");
  vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", withIdToken ? requestToken : "");
}

/** ファイルコマンドのファイルを、名前から値への対応として読みます。 */
async function readCommandFile(file: string): Promise<Record<string, string>> {
  return Object.fromEntries(
    (await readFile(file, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)] as const;
      }),
  );
}

/** プロセスがまだ居るかを返します。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (hasErrorCode(err, "ESRCH")) {
      return false;
    }
    throw err;
  }
}

/** `condition`が真になるまで、少しずつ待ちます。 */
async function waitUntil(condition: () => boolean | Promise<boolean>, tries = 100): Promise<void> {
  if (await condition()) {
    return;
  }
  if (tries <= 0) {
    throw new Error("the condition did not become true");
  }
  await setTimeout(50);
  return waitUntil(condition, tries - 1);
}

/** ファイルがあるかを返します。 */
async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if (hasErrorCode(err, "ENOENT")) {
      return false;
    }
    throw err;
  }
}

describe("setup", () => {
  // 検査に関係しないワークフローコマンドの出力を抑えます。
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("keeps a token file for later steps on an untrusted runner", async () => {
    await withTempDir(async (dir) => {
      const token = makeIdToken();
      await withServer(respond(token), async (server) => {
        const files = await prepareRunner(dir, { trusted: false } as const);
        stubJob(server, true);

        await setup();

        const output = await readCommandFile(files.output);
        const tokenPath = output["token-file"] ?? "";
        expect(output["trusted"]).toBe("false");
        expect(tokenPath.startsWith(`${dir}/`)).toBe(true);
        expect(await readCommandFile(files.env)).toEqual({
          NIKS3_SERVER_URL: server.url.href,
          NIKS3_AUTH_TOKEN_FILE: tokenPath,
        } as const);
        expect(await readFile(tokenPath, "utf8")).toBe(`${token}\n`);
        expect((await stat(tokenPath)).mode & 0o777).toBe(0o600);

        // トークンは、サーバが案内するaudienceで、ランナーが渡したトークンを使って取得します。
        const tokenRequestUrl = requestUrl(server, 1);
        expect(tokenRequestUrl.pathname).toBe("/token");
        expect(tokenRequestUrl.searchParams.get("audience")).toBe(audience);
        expect(server.requests.at(1)?.headers.authorization).toBe(`Bearer ${requestToken}`);

        // 更新処理は切り離して動き続けるので、post stepが止めてトークンのファイルを消します。
        const state = await readCommandFile(files.state);
        const pid = Number.parseInt(state["daemonPid"] ?? "", 10);
        expect(isAlive(pid)).toBe(true);
        // 更新処理は起動してからPIDファイルを置くので、置かれるのを待ちます。
        await waitUntil(() => exists(state["daemonPidPath"] ?? ""));
        Object.entries(state).forEach(([name, value]) => {
          vi.stubEnv(`STATE_${name}`, value);
        });

        await post();

        await waitUntil(() => !isAlive(pid));
        expect(await exists(tokenPath)).toBe(false);
      });
    });
  });

  test("only reports the trust when the nix-daemon trusts the runner", async () => {
    await withTempDir(async (dir) => {
      await withServer(respond(makeIdToken()), async (server) => {
        const files = await prepareRunner(dir, { trusted: true } as const);
        stubJob(server, true);

        await setup();

        expect(await readCommandFile(files.output)).toEqual({ trusted: "true" } as const);
        expect(await readCommandFile(files.env)).toEqual({});
        // niks3-actionが`post-build-hook`でpushするので、トークンは取得しません。
        expect(server.requests).toHaveLength(0);
        // 作業ディレクトリも作りません。
        expect((await readdir(dir)).toSorted()).toEqual(["bin", "env", "output", "state"]);
      });
    });
  });

  test("writes no token file in a job that gets no OIDC token", async () => {
    await withTempDir(async (dir) => {
      await withServer(respond(makeIdToken()), async (server) => {
        const files = await prepareRunner(dir, { trusted: false } as const);
        stubJob(server, false);

        await setup();

        // 走査方式のpushは止めさせるので、信頼されていないことは出力します。
        expect(await readCommandFile(files.output)).toEqual({ trusted: "false" } as const);
        expect(await readCommandFile(files.env)).toEqual({});
        expect(server.requests).toHaveLength(0);
      });
    });
  });

  test("leaves the push to niks3-action when the trust is unknown", async () => {
    await withTempDir(async (dir) => {
      await withServer(respond(makeIdToken()), async (server) => {
        const files = await prepareRunner(dir, { url: "daemon" } as const);
        stubJob(server, true);

        await setup();

        expect(await readCommandFile(files.output)).toEqual({ trusted: "" } as const);
        expect(await readCommandFile(files.env)).toEqual({});
        expect(server.requests).toHaveLength(0);
      });
    });
  });
});
