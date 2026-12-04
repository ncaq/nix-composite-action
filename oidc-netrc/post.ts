// post stepです。
// 書き直しの処理を止めて、netrcを消します。
// このアクションはniks3-actionより先にsetupするので、
// post stepは逆順でniks3-actionの後に動き、
// niks3-actionがアップロードの完了を待っている間もnetrcは有効なままです。

import { readFile, rm } from "node:fs/promises";
import process from "node:process";
import { errorMessage } from "./netrc.ts";
import { getState, group, info, warning } from "./workflow-command.ts";

function stopRefresher(): void {
  const pid = Number.parseInt(getState("daemonPid"), 10);
  if (!(pid > 0)) {
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    info(`stopped the netrc refresher (pid ${pid})`);
  } catch {
    warning(`the netrc refresher (pid ${pid}) had already exited`);
  }
}

async function showRefresherLog(): Promise<void> {
  const logPath = getState("daemonLog");
  if (logPath === "") {
    return;
  }
  try {
    group("netrc refresher log", await readFile(logPath, "utf8"));
  } catch (err) {
    warning(`could not read the netrc refresher log: ${errorMessage(err)}`);
  }
}

/**
 * netrcと引き継いだ認証情報の写しを消します。
 * RUNNER_TEMPはランナーがジョブの終わりに空にしますが、
 * 期限切れでもトークンや認証情報を置いたままにする理由は無いためです。
 */
async function removeNetrcFiles(): Promise<void> {
  await Promise.all(
    [getState("netrcPath"), getState("netrcBasePath")]
      .filter((file) => file !== "")
      .map((file) => rm(file, { force: true })),
  );
}

export async function post(): Promise<void> {
  stopRefresher();
  await showRefresherLog();
  await removeNetrcFiles();
}
