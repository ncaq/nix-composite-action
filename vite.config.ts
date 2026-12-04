import { configDefaults, defineConfig } from "vitest/config";

// `oidc-netrc`はランナーのNode.jsが型を取り除いて直接実行するのでビルドしません。
// Vitestの設定にだけ使います。
const config: ReturnType<typeof defineConfig> = defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "**/.direnv/**", "**/dist/**"],
  },
});
export default config;
