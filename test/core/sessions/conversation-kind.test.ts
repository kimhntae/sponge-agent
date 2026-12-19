import { describe, expect, it } from "vitest";
import { conversationKindOf } from "../../../src/core/sessions/conversation-kind.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";

const key = (k: string) => normalizeStoreSessionKey(k);
const TRUSTS: Record<string, SessionTrust | undefined> = {
  "live-owner": { reach: "owner-only", trust: "live-owner" },
  "deferred-owner": { reach: "owner-only", trust: "deferred-owner" },
  "third-party": { reach: "third-party", trust: "third-party" },
  unknown: undefined,
};

describe("conversationKindOf — 신뢰 × 키 종류", () => {
  it("cron·subagent·acp 키는 신뢰와 무관하게 그 종류", () => {
    for (const trust of Object.values(TRUSTS)) {
      expect(conversationKindOf(key("project:main:cron:job-1"), trust)).toBe("cron");
      expect(conversationKindOf(key("project:main:subagent:x"), trust)).toBe("subagent");
      expect(conversationKindOf(key("project:main:acp:x"), trust)).toBe("subagent");
    }
  });

  it("owner-direct 는 live-owner ∧ 키 종류 main/other 일 때만", () => {
    for (const k of ["project:main:main", "project:main:cli:main", "project:main:tg:42"]) {
      expect(conversationKindOf(key(k), TRUSTS["live-owner"])).toBe("owner-direct");
      expect(conversationKindOf(key(k), TRUSTS["deferred-owner"])).toBe("third-party");
      expect(conversationKindOf(key(k), TRUSTS["third-party"])).toBe("third-party");
    }
  });

  it("신뢰 미상은 third-party", () => {
    expect(conversationKindOf(key("project:main:cli:main"), undefined)).toBe("third-party");
  });
});
