import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  appendFileCommand,
  escapeData,
  getInput,
  getState,
} from "../oidc-netrc/workflow-command.ts";

describe("escapeData", () => {
  test("escapes characters that end a workflow command", () => {
    expect(escapeData("100%\r\nnext")).toBe("100%25%0D%0Anext");
  });
});

describe("getInput", () => {
  test("reads the upper case variable keeping hyphens", () => {
    expect(getInput("server-url", { "INPUT_SERVER-URL": " https://example.com \n" })).toBe(
      "https://example.com",
    );
  });

  test("returns an empty string for a missing input", () => {
    expect(getInput("mode", {})).toBe("");
  });
});

describe("getState", () => {
  test("reads the STATE_ variable", () => {
    expect(getState("daemonPid", { STATE_daemonPid: "123" })).toBe("123");
    expect(getState("daemonPid", {})).toBe("");
  });
});

describe("appendFileCommand", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-command-test-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("appends name=value lines", () => {
    const file = path.join(dir, "state");
    fs.writeFileSync(file, "");
    const env = { GITHUB_STATE: file };
    appendFileCommand("GITHUB_STATE", "a", "1", env);
    appendFileCommand("GITHUB_STATE", "b", "2", env);
    expect(fs.readFileSync(file, "utf8")).toBe("a=1\nb=2\n");
  });

  test("rejects a value with a newline", () => {
    const file = path.join(dir, "state");
    expect(() => {
      appendFileCommand("GITHUB_STATE", "a", "1\n2", { GITHUB_STATE: file });
    }).toThrow("newline");
  });

  test("fails without the file command variable", () => {
    expect(() => {
      appendFileCommand("GITHUB_STATE", "a", "1", {});
    }).toThrow("GITHUB_STATE is not set");
  });
});
