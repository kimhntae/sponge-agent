// T-554 D7 · T9 — the one process time zone fallback.
import { describe, expect, it } from "vitest";
import { processTimeZone } from "../../../src/platform/locale/os-time-zone.js";

const osZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe("processTimeZone — 프로세스 시간대 폴백 한 곳 (T-554 D7·T9)", () => {
  it("T9 C6 주입값이 있으면 그대로", () => {
    expect(processTimeZone("Asia/Seoul")).toBe("Asia/Seoul");
  });

  it("T9 C6 주입값이 없으면 OS 시간대", () => {
    expect(processTimeZone(undefined)).toBe(osZone);
    expect(processTimeZone()).toBe(osZone);
  });

  // The six former call sites differed: two (`schedule.ts` trim, `late-run.ts` ||) treated "" as "none",
  // four (`??`, and the schedule-line copy) kept it. This function keeps "" (the `??` side); the two blank-as-none
  // callers turn "" into undefined before calling, so each call site behaves as before.
  it("T9 빈 문자열은 ?? 쪽을 따라 그대로 둔다 (빈 값을 폴백하는 호출부는 넘기기 전에 undefined 로 바꾼다)", () => {
    expect(processTimeZone("")).toBe("");
  });
});
