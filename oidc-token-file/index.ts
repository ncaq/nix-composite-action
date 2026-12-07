// niks3-actionが`post-build-hook`でpushできない時に、
// ジョブが自分でビルドしたものを`niks3 push`でキャッシュへpushできるように、
// GitHubのOIDCトークンを書いたファイルを用意して期限が切れる前に書き直し続けます。
//
// niks3-actionは`post-build-hook`でビルドのたびにpushします。
// nix-daemonは信頼したユーザから送られた`post-build-hook`しか受け入れないので、
// 信頼されていないランナーではこの方法が使えません。
// nix-daemonが信頼していても、niks3-actionは`trusted-users`のグループの指定を見ないので、
// グループの指定で信頼されているランナーでは、niks3-actionの方がこの方法を使いません。
// その時のniks3-actionは、ジョブの前後で`/nix/store`を見比べて増えたパスを全てpushしますが、
// ストアをホストや他のランナーと共有していると、ジョブと無関係に増えたパスまでpushしてしまいます。
// そこでこのアクションを呼ぶ側はniks3-actionのpushを止めて、
// 何をpushするかを知っているジョブ自身にpushさせます。
//
// `niks3`は`NIKS3_SERVER_URL`と`NIKS3_AUTH_TOKEN_FILE`を読むので、
// ジョブは引数を足さずに`niks3 push`を呼べます。
// `nix-fast-build`の`--niks3-server`も同じ環境変数のまま`niks3 push`を呼びます。
// `niks3`はトークンのファイルを読み直すので、
// ファイルを書き換えれば、動いている途中の`niks3`にも新しいトークンが使われます。
//
// niks3-actionはトークンを出力するスクリプトも用意しますが、
// `niks3`がスクリプトを受け取るのはコマンドライン引数だけです。
// `nix-fast-build`のように`niks3`の引数を決められない道具からは使えないので、ファイルで渡します。
//
// 実行の仕方と、型を取り除くだけで済ませる制約は`oidc-netrc`と同じです。
// トークンの取得と書き直しの処理も`oidc-netrc`のものを使います。
//
// このファイルは入口で、main stepとpost stepのどちらとして起動されたかを振り分けます。
// 更新処理は`oidc-netrc`の入口から起動するので、ここでは扱いません。

import { errorMessage } from "../oidc-netrc/netrc.ts";
import { getState, setFailed, warning } from "../oidc-netrc/workflow-command.ts";
import { post } from "./post.ts";
import { setup } from "./setup.ts";

/** 起動のされ方を見て、main stepかpost stepを実行します。 */
async function main(): Promise<void> {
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
