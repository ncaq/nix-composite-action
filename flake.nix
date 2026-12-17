{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    flake-parts.url = "github:hercules-ci/flake-parts";
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    inputs@{
      flake-parts,
      treefmt-nix,
      ...
    }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      imports = [
        treefmt-nix.flakeModule
      ];

      systems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];

      perSystem =
        {
          pkgs,
          lib,
          ...
        }:
        let
          # `oidc-netrc`と`oidc-token-file`はランナーのNode.js 24が直接実行するので、
          # 型検査やテストも同じメジャーバージョンで行います。
          nodejs = pkgs.nodejs_24;

          npmFileset = lib.fileset.unions [
            ./package.json
            ./package-lock.json
          ];

          npmRoot = lib.fileset.toSource {
            root = ./.;
            fileset = npmFileset;
          };

          nodeModules = pkgs.importNpmLock.buildNodeModules {
            inherit
              nodejs
              npmRoot
              ;
          };

          tsFileset = lib.fileset.unions [
            npmFileset

            ./.github/scripts
            ./oidc-netrc
            ./oidc-token-file
            ./test

            ./.editorconfig
            ./.gitignore
            # `test/action-outputs.test.ts`が、参照しているステップの出力があるかを読みます。
            ./action.yml
            ./eslint.config.ts
            ./tsconfig.json
            ./vite.config.ts
          ];

          tsRoot = lib.fileset.toSource {
            root = ./.;
            fileset = tsFileset;
          };

          # npm run経由でスクリプト実行を簡単にするためのヘルパー。
          mkNpmCheck =
            name: script:
            pkgs.runCommand name
              {
                nativeBuildInputs = [
                  nodejs
                  pkgs.importNpmLock.hooks.linkNodeModulesHook
                ];
                npmDeps = nodeModules;
              }
              ''
                cp -r ${tsRoot}/. .
                # vitestはnode_modules/.vitest-cacheなどに書き込むため、
                # node_modules自体をストアへのリンクにするのではなく、
                # devShellと同じく書き込み可能なディレクトリを作って中身をリンクする。
                linkNodeModulesHook
                npm run ${script}
                touch $out
              '';

          # niks3-actionは自身が固定するniks3のバージョンを前提に動作しますが、
          # nixpkgsのniks3は上流のリリースに追従するまで時間がかかるため、
          # 上流のリポジトリから直接取得します。
          # flake inputではなく`fetchTree`でコミットを固定しているのは、
          # Renovateのnixマネージャがflake inputのタグを書き換えられないためです。
          # `rev`とその後ろのタグのコメントは、
          # renovate.jsonのカスタムマネージャがniks3-actionと同時に更新します。
          # 行の形式を変える時はrenovate.jsonの正規表現も合わせてください。
          niks3-src = builtins.fetchTree {
            type = "github";
            owner = "Mic92";
            repo = "niks3";
            rev = "3a0b84e4f909726de179b9f210e1ed1e56767b2e"; # v1.19.0
          };
          niks3-packages = import "${niks3-src}/nix/packages" { inherit pkgs; };
        in
        {
          treefmt.config = {
            projectRootFile = "flake.nix";
            programs = {
              actionlint.enable = true;
              deadnix.enable = true;
              nixfmt.enable = true;
              prettier.enable = true;
              shellcheck.enable = true;
              shfmt.enable = true;
              statix.enable = true;
              typos = {
                enable = true;
                # 綴りの誤りは報告するだけにして、書き換えさせない。
                # 固有名詞や識別子が別の語へ黙って書き換わると、
                # コーディングエージェントなどが変更に気付かず混乱する。
                # 報告を見て、本当の誤りなら手で直し、正しい表記なら_typos.tomlへ登録する。
                autoFix = false;
              };
              zizmor.enable = true;
            };
            settings.formatter = {
              action-validator = {
                command = pkgs.action-validator;
                includes = [
                  ".github/workflows/*.yml"
                  "action.yml"
                  "oidc-netrc/action.yml"
                  "oidc-token-file/action.yml"
                ];
              };
              editorconfig-checker = {
                command = pkgs.editorconfig-checker;
                includes = [ "*" ];
              };
              # treefmt-nixのprettierの既定の対象に含まれていないため追加します。
              # npmのprettierの`lint:prettier`はこれも検査します。
              prettier.includes = [ "*.jsonc" ];
              zizmor.options = [ "--pedantic" ];
            };
          };

          checks = {
            lint-eslint = mkNpmCheck "lint-eslint" "lint:eslint";
            lint-prettier = mkNpmCheck "lint-prettier" "lint:prettier";
            lint-tsc = mkNpmCheck "lint-tsc" "lint:tsc";
            test = mkNpmCheck "test" "test";
          };

          packages = {
            # flake.lockの管理バージョンをre-exportすることで安定した利用を促進。
            inherit (pkgs)
              nix-fast-build
              ;
            # action.ymlからランナーの情報を表示するために参照します。
            # 利用側の全てのジョブで取得するため、クロージャを小さくします。
            # nixpkgsの`fastfetch`は画像やGPUのAPIなどの任意のライブラリを、
            # `LD_LIBRARY_PATH`で渡すラッパーなので約431MiBあります。
            # ラップしていない`fastfetch-unwrapped`も、
            # 補完スクリプトがpython3を参照して約219MiBあります。
            # 補完は使わないので消して約40MiBにします。
            # `fastfetch-unwrapped`は任意のライブラリを実行時にdlopenするだけですが、
            # 全ての機能を有効にしてビルドするため、
            # EFLやImageMagickやZFSなどの大きなビルド時の依存を要求します。
            # `gpu`モジュールはPCIでGPUが見つからない時にVulkanやOpenCLなどを試しますが、
            # アクションはラッパーの無いバイナリを実行するので、
            # それらのライブラリはどのみち読み込めません。
            # 表示する他のモジュールは任意のライブラリを使いません。
            # 外しても出力は変わらないので、
            # ビルド入力から外して機能ごとビルドしないようにし、
            # このリポジトリのCIやキャッシュを使えないランナーでのビルドを軽くします。
            # 上流のCMakeは見つからない任意のライブラリの機能を無効にしてビルドを続けるため、
            # `ENABLE_*`を個別に列挙して無効にする必要はありません。
            # cache.nixos.orgには無いので、
            # niks3と同じくこのリポジトリのCIがniks3-public.ncaq.netにpushしたものを取得します。
            fastfetch = pkgs.fastfetch-unwrapped.overrideAttrs (old: {
              # 外すものではなく残すものを名前で列挙して上流の`buildInputs`から絞ります。
              # 上流が任意のライブラリを足しても黙ってビルド時の依存が増えず、
              # 残すyyjsonやmacOSのSDKの版の変更には追随できます。
              buildInputs = lib.filter (
                p:
                lib.elem (lib.getName p) [
                  "apple-sdk"
                  "yyjson"
                ]
              ) old.buildInputs;
              cmakeFlags = old.cmakeFlags ++ [
                (lib.cmakeBool "BUILD_FLASHFETCH" false)
              ];
              postInstall = (old.postInstall or "") + ''
                rm -r "$out/share/bash-completion" "$out/share/zsh" "$out/share/fish"
              '';
            });
            # action.ymlから参照します。
            # GitHubのリリースアセットサーバは度々ダウンするため、
            # niks3-actionにリリースアセットをダウンロードさせずにNix経由で取得します。
            # niks3-actionは`niks3`と同じディレクトリにある`niks3-hook`を起動しますが、
            # 上流では別々のパッケージなので1つにまとめます。
            niks3 = pkgs.symlinkJoin {
              pname = "niks3";
              inherit (niks3-packages.niks3) version;
              paths = [
                niks3-packages.niks3
                niks3-packages.niks3-hook
              ];
              meta.mainProgram = "niks3";
            };
          };

          devShells.default = pkgs.mkShell {
            buildInputs = with pkgs; [
              # treefmtで指定したプログラムの単体版。
              action-validator
              actionlint
              deadnix
              editorconfig-checker
              nixfmt
              prettier
              shellcheck
              shfmt
              statix
              typos
              zizmor

              # nixの関連ツール。
              nix-fast-build

              # GitHub関連ツール。
              gh

              # Node.js
              nodejs
            ];
            packages = [ pkgs.importNpmLock.hooks.linkNodeModulesHook ];
            npmDeps = nodeModules;
          };
        };
    };

  nixConfig = {
    extra-substituters = [
      "https://cache.nixos.org/"
      "https://niks3-public.ncaq.net/"
      "https://ncaq.cachix.org/"
      "https://nix-community.cachix.org/"
    ];
    extra-trusted-public-keys = [
      "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
      "niks3-public.ncaq.net-1:e/B9GomqDchMBmx3IW/TMQDF8sjUCQzEofKhpehXl04="
      "ncaq.cachix.org-1:XF346GXI2n77SB5Yzqwhdfo7r0nFcZBaHsiiMOEljiE="
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
    ];
  };
}
