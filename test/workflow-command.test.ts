import { readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import {
  appendFileCommand,
  escapeData,
  getInput,
  getState,
} from "../oidc-netrc/workflow-command.ts";
import { withTempDir } from "./helper.ts";

describe("escapeData", () => {
  test("escapes characters that end a workflow command", () => {
    expect(escapeData("100%\r\nnext")).toBe("100%25%0D%0Anext");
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
