import { accessSync, constants } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import type * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { hasErrorCode } from "../oidc-netrc/netrc.ts";
import { post } from "../oidc-token-file/post.ts";
import {
  classifyHookUse,
  daemonTrustedOutput,
  hookUsableOutput,
  listsTrustedUser,
  setup,
} from "../oidc-token-file/setup.ts";
import type { TestServer } from "./helper.ts";
import {
  makeJwt,
  requestUrl,
  respondJson,
  respondStatus,
  withServer,
  withTempDir,
} from "./helper.ts";

describe("listsTrustedUser", () => {
  test("finds the user name or the wildcard", () => {
    expect(listsTrustedUser("root runner", "runner")).toBe(true);
    expect(listsTrustedUser("root *", "runner")).toBe(true);
    expect(listsTrustedUser("root", "runner")).toBe(false);
  });

  // niks3-actionはグループの指定を見ないので、同じく見ません。
  test("does not take a group as the user", () => {
    expect(listsTrustedUser("root @runner @wheel", "runner")).toBe(false);
  });
});

describe("classifyHookUse", () => {
  test("is usable only when both the nix-daemon and niks3-action see the user as trusted", () => {
    expect(classifyHookUse("trusted", true)).toBe("usable");
  });

  test("is unusable when the nix-daemon ignores the hook", () => {
    expect(classifyHookUse("untrusted", true)).toBe("unusable");
    expect(classifyHookUse("untrusted", false)).toBe("unusable");
  });

  // nix-daemonがグループの指定で信頼している時に起きます。
  test("is unusable when niks3-action would scan the store", () => {
    expect(classifyHookUse("trusted", false)).toBe("unusable");
    expect(classifyHookUse("unknown", false)).toBe("unusable");
  });

  test("is unknown when only the nix-daemon gives no answer", () => {
    expect(classifyHookUse("unknown", true)).toBe("unknown");
  });
});

describe("hookUsableOutput", () => {
  test("tells whether niks3-action can push through the hook", () => {
    expect(hookUsableOutput("usable")).toBe("true");
    expect(hookUsableOutput("unusable")).toBe("false");
  });

  // 呼ぶ側は`false`の時だけniks3-actionのpushを止めます。
  test("is empty when it could not be determined", () => {
    expect(hookUsableOutput("unknown")).toBe("");
  });
});

describe("daemonTrustedOutput", () => {
  test("tells whether the nix-daemon trusts the runner user", () => {
    expect(daemonTrustedOutput("trusted")).toBe("true");
    expect(daemonTrustedOutput("untrusted")).toBe("false");
  });

  // 呼ぶ側は`false`の時だけniks3-actionを呼ぶのをやめます。
  test("is empty when the nix-daemon gives no answer", () => {
    expect(daemonTrustedOutput("unknown")).toBe("");
  });
});

/** サーバがOIDCトークンに要求するaudienceです。 */
const audience = "https://cache.example.com" as const;
/** ランナーがトークンの発行元へのリクエストに使わせるトークンです。 */
const requestToken = "request-token" as const;
/** テストを動かしているユーザの名前です。 */
const username = os.userInfo().username;
/** テストを動かしているユーザが、ストアに直接書けるかです。 */
const storeIsWritable = ((): boolean => {
  try {
    accessSync("/nix/store", constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();

/** 5分後に切れるOIDCトークンを作ります。 */
function makeIdToken(): string {
  return makeJwt({ aud: audience, exp: Math.floor(Date.now() / 1000) + 300 } as const);
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** `/api/cache-config`かどうかでリクエストを振り分けます。 */
function route(cacheConfig: Handler, token: Handler): Handler {
  return (req, res) => {
    (req.url?.startsWith("/api/cache-config") === true ? cacheConfig : token)(req, res);
  };
}

/** niks3サーバの`/api/cache-config`の代わりに、`oidcAudience`を案内します。 */
function respondCacheConfig(oidcAudience: string): Handler {
  return (_req, res) => {
    respondJson(res, {
      substituter_url: "https://cache.example.com",
      oidc_audience: oidcAudience,
    } as const);
  };
}

/** OIDCトークンの発行元の代わりに、`token`を返します。 */
function respondToken(token: string): Handler {
  return (_req, res) => {
    respondJson(res, { value: token } as const);
  };
}

/** niks3サーバとOIDCトークンの発行元の代わりを、どちらも成功させます。 */
function respond(token: string): Handler {
  return route(respondCacheConfig(audience), respondToken(token));
}

/** ランナーがステップへ渡すファイルコマンドのファイルです。 */
interface CommandFiles {
  output: string;
  env: string;
  state: string;
}

/** 代わりの`nix`の答えです。 */
interface FakeNix {
  /** `nix store info --json`の出力です。`undefined`なら`nix`を失敗させます。 */
  storeInfo: object | undefined;
  /** `nix config show trusted-users`の出力です。 */
  trustedUsers: string;
}

/** nix-daemonがユーザを信頼していて、`trusted-users`に名前も並んでいるランナーです。 */
const trustedRunner = { storeInfo: { trusted: true }, trustedUsers: `root ${username}` } as const;
/** nix-daemonがユーザを信頼していないランナーです。 */
const untrustedRunner = { storeInfo: { trusted: false }, trustedUsers: "root" } as const;

/** 代わりの`nix`を置いて、ランナーがステップへ渡す環境変数を用意します。 */
async function prepareRunner(dir: string, fakeNix: FakeNix): Promise<CommandFiles> {
  const bin = path.join(dir, "bin");
  const nix = path.join(bin, "nix");
  await mkdir(bin);
  const storeInfo =
    fakeNix.storeInfo == null ? "exit 1" : `echo '${JSON.stringify(fakeNix.storeInfo)}'`;
  await writeFile(
    nix,
    [
      "#!/bin/sh",
      'case "$1" in',
      `  store) ${storeInfo} ;;`,
      `  config) echo '${fakeNix.trustedUsers}' ;;`,
      "esac",
      "",
    ].join("\n"),
  );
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

/** アクションの入力と、OIDCトークンが発行されるジョブの環境変数を用意します。 */
function stubJob(server: TestServer, withIdToken: boolean, mode = "auto"): void {
  vi.stubEnv("INPUT_SERVER-URL", server.url.href);
  vi.stubEnv("INPUT_MODE", mode);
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

/**
 * `setup`が起動した更新処理が残っていれば止めます。
 * 更新処理は切り離して動くので、テストが途中で失敗すると、
 * 閉じたテストサーバへ取り直しを試み続けるプロセスが残ってしまいます。
 */
async function killStartedRefresher(files: CommandFiles): Promise<void> {
  const pid = Number.parseInt((await readCommandFile(files.state))["daemonPid"] ?? "", 10);
  if (pid > 0 && isAlive(pid)) {
    process.kill(pid, "SIGKILL");
  }
}

/**
 * 代わりのランナーとサーバを用意して`setup`を実行し、結果を`check`に渡します。
 * 終わったら、起動した更新処理を止めます。
 */
async function withSetup(
  options: { fakeNix: FakeNix; handler: Handler; withIdToken?: boolean; mode?: string },
  check: (context: { dir: string; files: CommandFiles; server: TestServer }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    await withServer(options.handler, async (server) => {
      const files = await prepareRunner(dir, options.fakeNix);
      stubJob(server, options.withIdToken ?? true, options.mode);
      try {
        await setup();
        await check({ dir, files, server });
      } finally {
        await killStartedRefresher(files);
      }
    });
  });
}

/**
 * トークンのファイルを書かなかった時の、出力と環境変数を確かめます。
 * pushできないだけの時にステップを失敗させないことは、
 * `withSetup`の中の`setup`が例外を投げずに終わることで確かめています。
 */
async function expectNoTokenFile(
  files: CommandFiles,
  outputs: { "daemon-trusted": string; "hook-usable": string },
): Promise<void> {
  expect(await readCommandFile(files.output)).toEqual(outputs);
  expect(await readCommandFile(files.env)).toEqual({});
}

/** nix-daemonが信頼していて、niks3-actionが`post-build-hook`でpushできる時の出力です。 */
const usableOutputs = { "daemon-trusted": "true", "hook-usable": "true" } as const;
/** nix-daemonが信頼していない時の出力です。 */
const untrustedOutputs = { "daemon-trusted": "false", "hook-usable": "false" } as const;
/** nix-daemonが信頼しているかを答えない時の出力です。 */
const unknownOutputs = { "daemon-trusted": "", "hook-usable": "" } as const;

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
    const token = makeIdToken();
    await withSetup(
      { fakeNix: untrustedRunner, handler: respond(token) },
      async ({ dir, files, server }) => {
        const output = await readCommandFile(files.output);
        const tokenPath = output["token-file"] ?? "";
        // 呼ぶ側は、無視される設定を送るだけになるniks3-actionを呼びません。
        expect(output["daemon-trusted"]).toBe("false");
        expect(output["hook-usable"]).toBe("false");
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
      },
    );
  });

  // nix-daemonがグループの指定で信頼していると、niks3-actionは走査方式に切り替えます。
  // ストアに直接書ける時は、niks3-actionは`trusted-users`を見ずに信頼されていると見るので、
  // この食い違いは起きません。Nixのサンドボックスの中がそうなので、そこでは試せません。
  // 判定そのものは`classifyHookUse`と`listsTrustedUser`のテストが、サンドボックスの中でも確かめます。
  test.skipIf(storeIsWritable)(
    "keeps a token file when only niks3-action sees the runner as untrusted",
    async () => {
      const token = makeIdToken();
      await withSetup(
        {
          fakeNix: { storeInfo: { trusted: true }, trustedUsers: "root @wheel" },
          handler: respond(token),
        },
        async ({ files }) => {
          const output = await readCommandFile(files.output);
          // nix-daemonは設定を受け入れるので、呼ぶ側はniks3-actionを呼んでpushだけを止めます。
          expect(output["daemon-trusted"]).toBe("true");
          expect(output["hook-usable"]).toBe("false");
          expect(await readFile(output["token-file"] ?? "", "utf8")).toBe(`${token}\n`);
        },
      );
    },
  );

  test("only reports that the hook is usable on a trusted runner", async () => {
    await withSetup(
      { fakeNix: trustedRunner, handler: respond(makeIdToken()) },
      async ({ dir, files, server }) => {
        await expectNoTokenFile(files, usableOutputs);
        // niks3-actionが`post-build-hook`でpushするので、トークンは取得しません。
        expect(server.requests).toHaveLength(0);
        // 作業ディレクトリも作りません。
        expect((await readdir(dir)).toSorted()).toEqual(["bin", "env", "output", "state"]);
      },
    );
  });

  // CIがGitHubホステッドのランナーでこのアクションを検査するための指定です。
  test("writes the token file on a trusted runner when the mode is always", async () => {
    const token = makeIdToken();
    await withSetup(
      { fakeNix: trustedRunner, handler: respond(token), mode: "always" },
      async ({ files }) => {
        const output = await readCommandFile(files.output);
        // niks3-actionのpushは止めさせません。
        expect(output["hook-usable"]).toBe("true");
        expect(await readFile(output["token-file"] ?? "", "utf8")).toBe(`${token}\n`);
      },
    );
  });

  test("writes no token file in a job that gets no OIDC token", async () => {
    await withSetup(
      { fakeNix: untrustedRunner, handler: respond(makeIdToken()), withIdToken: false },
      async ({ files, server }) => {
        // 走査方式のpushは止めさせるので、`post-build-hook`を使えないことは出力します。
        await expectNoTokenFile(files, untrustedOutputs);
        expect(server.requests).toHaveLength(0);
      },
    );
  });

  test("leaves the push to niks3-action when the trust is unknown", async () => {
    await withSetup(
      {
        fakeNix: { storeInfo: { url: "daemon" }, trustedUsers: `root ${username}` },
        handler: respond(makeIdToken()),
      },
      async ({ files, server }) => {
        await expectNoTokenFile(files, unknownOutputs);
        expect(server.requests).toHaveLength(0);
      },
    );
  });

  test("leaves the push to niks3-action when nix cannot tell the trust", async () => {
    await withSetup(
      {
        fakeNix: { storeInfo: undefined, trustedUsers: `root ${username}` },
        handler: respond(makeIdToken()),
      },
      async ({ files }) => {
        await expectNoTokenFile(files, unknownOutputs);
      },
    );
  });

  test("continues without a token file when the server gives no cache-config", async () => {
    await withSetup(
      {
        fakeNix: untrustedRunner,
        // 再試行しても結果が変わらないエラーにして、再試行を待たせません。
        handler: route((_req, res) => {
          respondStatus(res, 404);
        }, respondToken(makeIdToken())),
      },
      async ({ files }) => {
        await expectNoTokenFile(files, untrustedOutputs);
      },
    );
  });

  test("continues without a token file when the server has no OIDC audience", async () => {
    await withSetup(
      {
        fakeNix: untrustedRunner,
        handler: route(respondCacheConfig(""), respondToken(makeIdToken())),
      },
      async ({ files, server }) => {
        await expectNoTokenFile(files, untrustedOutputs);
        // audienceが無ければ、トークンは取得しません。
        expect(server.requests).toHaveLength(1);
      },
    );
  });

  test("continues without a token file when the token endpoint rejects the request", async () => {
    await withSetup(
      {
        fakeNix: untrustedRunner,
        handler: route(respondCacheConfig(audience), (_req, res) => {
          respondStatus(res, 403);
        }),
      },
      async ({ files }) => {
        await expectNoTokenFile(files, untrustedOutputs);
      },
    );
  });
});
