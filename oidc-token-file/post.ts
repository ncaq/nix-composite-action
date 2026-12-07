// post stepです。
// 書き直しの処理を止めて、トークンのファイルを消します。
// このアクションはniks3-actionより先にsetupするので、
// post stepは逆順でniks3-actionの後に動きます。

import { rm } from "node:fs/promises";
import { showRefresherLog, stopSavedRefresher } from "../oidc-netrc/post.ts";
import { getState } from "../oidc-netrc/workflow-command.ts";

/**
 * トークンのファイルを消します。
 * RUNNER_TEMPはランナーがジョブの終わりに空にしますが、
 * 期限切れでもトークンを置いたままにする理由は無いためです。
 */
async function removeTokenFile(): Promise<void> {
  const tokenPath = getState("tokenPath");
  if (tokenPath !== "") {
    await rm(tokenPath, { force: true } as const);
  }
}

export async function post(): Promise<void> {
  await stopSavedRefresher();
  await showRefresherLog();
  await removeTokenFile();
}
