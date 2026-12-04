import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import process from "node:process";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  appendFileCommand,
  escapeData,
  getInput,
  getState,
  group,
  info,
  setSecret,
} from "../oidc-netrc/workflow-command.ts";
import { withTempDir } from "./helper.ts";

/** `f`が標準出力に書いた内容を返します。 */
function captureStdout(f: () => void): string {
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    f();
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("escapeData", () => {
  test("escapes characters that end a workflow command", () => {
    expect(escapeData("100%\r\nnext")).toBe("100%25%0D%0Anext");
  });
});

describe("info", () => {
  test("keeps a message on one line so that it cannot start a workflow command", () => {
    const output = captureStdout(() => {
      info("https://cache.example.com/\n::stop-commands::x\r\n::warning::y");
    });
    expect(output).toBe("https://cache.example.com/\\n::stop-commands::x\\r\\n::warning::y\n");
  });
});

describe("setSecret", () => {
  test("masks the secret in the later logs", () => {
    expect(captureStdout(() => setSecret("a%b"))).toBe("::add-mask::a%25b\n");
  });
});

describe("group", () => {
  test("stops workflow commands in the content", () => {
    const output = captureStdout(() => {
      group("log", "line\n::add-mask::secret\n");
    });
    const lines = output.split("\n");
    expect(lines.at(0)).toBe("::group::log");
    const stop = lines.at(1);
    const token = stop?.match(/^::stop-commands::(.+)$/)?.[1];
    expect(token).toBeDefined();
    expect(lines.slice(2)).toEqual([
      "line",
      "::add-mask::secret",
      `::${token}::`,
      "::endgroup::",
      "",
    ]);
  });
});

describe("getInput", () => {
  test("reads the upper case variable keeping hyphens", () => {
    expect(getInput("server-url", { "INPUT_SERVER-URL": " https://example.com \n" } as const)).toBe(
      "https://example.com",
    );
  });

  test("returns an empty string for a missing input", () => {
    expect(getInput("mode", {})).toBe("");
  });
});

describe("getState", () => {
  test("reads the STATE_ variable", () => {
    expect(getState("daemonPid", { STATE_daemonPid: "123" } as const)).toBe("123");
    expect(getState("daemonPid", {})).toBe("");
  });
});

describe("appendFileCommand", () => {
  test("appends name=value lines", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "state");
      await writeFile(file, "");
      const env = { GITHUB_STATE: file } as const;
      await appendFileCommand("GITHUB_STATE", "a", "1", env);
      await appendFileCommand("GITHUB_STATE", "b", "2", env);
      expect(await readFile(file, "utf8")).toBe("a=1\nb=2\n");
    });
  });

  test("rejects a value with a newline", async () => {
    await withTempDir(async (dir) => {
      const env = { GITHUB_STATE: path.join(dir, "state") } as const;
      await expect(appendFileCommand("GITHUB_STATE", "a", "1\n2", env)).rejects.toThrow("newline");
    });
  });

  test("fails without the file command variable", async () => {
    await expect(appendFileCommand("GITHUB_STATE", "a", "1", {})).rejects.toThrow(
      "GITHUB_STATE is not set",
    );
  });
});
