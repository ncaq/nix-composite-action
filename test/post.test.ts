import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import process from "node:process";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stopRefresher } from "../oidc-netrc/post.ts";
import { withTempDir } from "./helper.ts";

/**
 * 止められたかを確かめるための子プロセスを起動して`f`に渡し、終わったら止めます。
 * 子プロセスは何もせずに動き続けます。
 */
async function withChild<T>(f: (child: ChildProcess, pid: number) => Promise<T>): Promise<T> {
  const child = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000);"] as const,
    {
      stdio: "ignore",
    } as const,
  );
  const pid = child.pid;
  if (pid == null) {
    throw new Error("failed to start a child process");
  }
  try {
    return await f(child, pid);
  } finally {
    if (child.exitCode == null && child.signalCode == null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  }
}

/** 子プロセスがまだ動いているかを返します。 */
function isRunning(child: ChildProcess): boolean {
  return child.exitCode == null && child.signalCode == null;
}

/** 少し待ってから、子プロセスがシグナルを受けずに動いていることを確かめます。 */
async function expectStillRunning(child: ChildProcess): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(isRunning(child)).toBe(true);
}

describe("stopRefresher", () => {
  // 検査に関係しないワークフローコマンドの出力を抑えます。
  beforeEach(() => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("does not send a signal without the pid file", async () => {
    await withTempDir(async (dir) => {
      await withChild(async (child, pid) => {
        await stopRefresher(pid, path.join(dir, "daemon.pid"));
        await expectStillRunning(child);
      });
    });
  });

  test("does not send a signal when the pid file has another pid", async () => {
    await withTempDir(async (dir) => {
      await withChild(async (child, pid) => {
        const pidPath = path.join(dir, "daemon.pid");
        await writeFile(pidPath, String(pid + 1));
        await stopRefresher(pid, pidPath);
        await expectStillRunning(child);
      });
    });
  });

  test("terminates the refresher when the pid file has its pid", async () => {
    await withTempDir(async (dir) => {
      await withChild(async (child, pid) => {
        const pidPath = path.join(dir, "daemon.pid");
        await writeFile(pidPath, String(pid));
        const exited = once(child, "exit");
        await stopRefresher(pid, pidPath);
        await exited;
        expect(child.signalCode).toBe("SIGTERM");
      });
    });
  });
});
