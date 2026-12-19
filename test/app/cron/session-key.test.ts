import { describe, expect, it } from "vitest";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";

describe("buildCronSessionKey", () => {
  it("T1.1: 잡 id의 cron: 접두를 중복시키지 않는다", () => {
    expect(buildCronSessionKey("daily", "cron:abc")).toBe("project:daily:cron:abc");
  });

  it("T1.2: 접두가 없는 id는 그대로 붙인다", () => {
    expect(buildCronSessionKey("daily", "maintenance:p1")).toBe("project:daily:cron:maintenance:p1");
  });

  it("T1.3: 대문자는 정규화된다 (runtime의 키 정규화와 같은 결과)", () => {
    expect(buildCronSessionKey("Daily", "CRON:AbC")).toBe("project:daily:cron:abc");
  });

  it("T1.4: 같은 입력은 항상 같은 키 (결정성 — 잡당 세션 유지의 전제)", () => {
    const a = buildCronSessionKey("work", "cron:job-1");
    const b = buildCronSessionKey("work", "cron:job-1");
    expect(a).toBe(b);
  });
});
