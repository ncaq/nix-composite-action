// readに認証を要求するniks3サーバをNixのsubstituterとして読めるように、
// GitHubのOIDCトークンをパスワードにしたnetrcを書いて期限が切れる前に書き直し続けます。
//
// NixはHTTPの転送のたびにnetrcを読み直すので、
// ファイルを書き換えれば次のリクエストから新しいトークンが使われます。
//
// netrcは`/etc/nix/netrc`ではなく`RUNNER_TEMP`に書いて、
// `NIX_USER_CONF_FILES`に足したnix.confの`netrc-file`で指します。
// Nixのクライアントは設定ファイルで指定した設定をnix-daemonへ送り、
// nix-daemonは信頼されたユーザから送られた設定を受け入れるので、
// substituterから読むnix-daemonにも効きます。
// niks3-actionが`post-build-hook`を設定するのと同じ仕組みです。
// sudoが要らず、
// トークンがジョブの後に残らず、
// ランナーの既存のnetrcを書き換えずに済みます。
//
// ランナーのNode.js 24が型を取り除いてそのまま実行するので、
// ビルドせずにTypeScriptで書いています。
// 型を取り除くだけで済まない構文は`tsconfig.json`の`erasableSyntaxOnly`で禁止しています。
// アクションはリポジトリごと取得されるので、
// リポジトリのルートの`package.json`の`"type": "module"`によってESMとして実行されます。
//
// このファイルは入口で、
// main step、post step、バックグラウンドの更新処理のどれとして起動されたかを振り分けます。

import process from "node:process";
import { errorMessage } from "./netrc.ts";
import { post } from "./post.ts";
import { refresherEnv, runRefresher } from "./refresher.ts";
import { setup } from "./setup.ts";
import { getState, setFailed, warning } from "./workflow-command.ts";

/** 起動のされ方を見て、main step、post step、更新処理のどれかを実行します。 */
async function main(): Promise<void> {
  const refresherConfig = process.env[refresherEnv];
  if (refresherConfig != null && refresherConfig !== "") {
    // 更新処理から起動する子プロセスに引き継がないように消します。
    delete process.env[refresherEnv];
    await runRefresher(refresherConfig);
    return;
  }
  if (getState("isPost") === "true") {
    await post().catch((err: unknown) => {
      // post stepの失敗でジョブを落とす必要は無いので警告に留めます。
      warning(`post step failed: ${errorMessage(err)}`);
    });
    return;
  }
  await setup().catch((err: unknown) => {
    setFailed(errorMessage(err));
  });
}

await main();
