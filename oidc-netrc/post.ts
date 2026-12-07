// post stepです。
// 書き直しの処理を止めて、netrcを消します。
// このアクションはniks3-actionより先にsetupするので、
// post stepは逆順でniks3-actionの後に動き、
// niks3-actionがアップロードの完了を待っている間もnetrcは有効なままです。

import { readFile, rm } from "node:fs/promises";
import process from "node:process";
import { errorMessage, hasErrorCode } from "./netrc.ts";
import { getState, group, info, warning } from "./workflow-command.ts";

/**
 * 更新処理のPIDファイルに書かれたPIDを返します。
 * PIDファイルが無ければ、更新処理は既に終了しています。
 */
async function readRefresherPid(pidPath: string): Promise<number | undefined> {
  try {
    return Number.parseInt(await readFile(pidPath, "utf8"), 10);
  } catch (err) {
    if (hasErrorCode(err, "ENOENT")) {
      return undefined;
    }
    throw err;
  }
}

/**
 * 更新処理を止めます。
 * 更新処理が先に終了していると、保存したPIDは無関係なプロセスに再利用されているかもしれません。
 * 更新処理は動いている間だけPIDファイルを置くので、
 * PIDファイルがあり、中身が保存したPIDと一致する時だけシグナルを送ります。
 */
export async function stopRefresher(pid: number, pidPath: string): Promise<void> {
  const runningPid = await readRefresherPid(pidPath);
  if (runningPid == null) {
    info(`the token refresher (pid ${pid}) had already exited`);
    return;
  }
  if (runningPid !== pid) {
    warning(
      `not stopping the token refresher because its pid file has ${runningPid} instead of ${pid}`,
    );
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
    info(`stopped the token refresher (pid ${pid})`);
  } catch (err) {
    if (hasErrorCode(err, "ESRCH")) {
      info(`the token refresher (pid ${pid}) had already exited`);
    } else {
      warning(`could not stop the token refresher (pid ${pid}): ${errorMessage(err)}`);
    }
  }
  await rm(pidPath, { force: true } as const);
}

/**
 * 保存した状態を見て、更新処理が動いていれば止めます。
 * 更新処理を起動する前に失敗した時は、止めるものがありません。
 */
export async function stopSavedRefresher(): Promise<void> {
  const pid = Number.parseInt(getState("daemonPid"), 10);
  const pidPath = getState("daemonPidPath");
  if (pid > 0 && pidPath !== "") {
    await stopRefresher(pid, pidPath);
  }
}

/** 更新処理のログを、ジョブのログへ折り畳んで出します。 */
export async function showRefresherLog(): Promise<void> {
  const logPath = getState("daemonLog");
  if (logPath === "") {
    return;
  }
  try {
    group("token refresher log", await readFile(logPath, "utf8"));
  } catch (err) {
    warning(`could not read the token refresher log: ${errorMessage(err)}`);
  }
}

/**
 * netrcと引き継いだ認証情報の写しを消します。
 * RUNNER_TEMPはランナーがジョブの終わりに空にしますが、
 * 期限切れでもトークンや認証情報を置いたままにする理由は無いためです。
 */
async function removeNetrcFiles(): Promise<void> {
  await Promise.all(
    ([getState("netrcPath"), getState("netrcBasePath")] as const)
      .filter((file) => file !== "")
      .map((file) => rm(file, { force: true } as const)),
  );
}

export async function post(): Promise<void> {
  await stopSavedRefresher();
  await showRefresherLog();
  await removeNetrcFiles();
}
