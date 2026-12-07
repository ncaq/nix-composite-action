import { describe, expect, test } from "vitest";
import { classifyNixClientTrust } from "../oidc-netrc/nix.ts";

describe("classifyNixClientTrust", () => {
  test("reads the answer of the nix-daemon", () => {
    expect(classifyNixClientTrust({ trusted: true, url: "daemon" } as const)).toBe("trusted");
    expect(classifyNixClientTrust({ trusted: false, url: "daemon" } as const)).toBe("untrusted");
  });

  test("reads the number that an old Nix prints", () => {
    expect(classifyNixClientTrust({ trusted: 1 } as const)).toBe("trusted");
    expect(classifyNixClientTrust({ trusted: 0 } as const)).toBe("untrusted");
  });

  // 答えが無いのを信頼されていないと読むと、pushできるランナーでpushを止めてしまいます。
  test("does not take a missing answer as untrusted", () => {
    expect(classifyNixClientTrust({ url: "daemon" } as const)).toBe("unknown");
    expect(classifyNixClientTrust({ trusted: null } as const)).toBe("unknown");
    expect(classifyNixClientTrust(null)).toBe("unknown");
  });
});
