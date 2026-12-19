import { describe, expect, it } from "vitest";
import { decideIncompatible, type IncompatibleGatewayInput } from "../../../src/core/gateway/incompatible-policy.js";

const PID = 4101;
const idle = { activeRuns: 0, clients: 0 };

describe("decideIncompatible — 버전이 다른 Gateway 를 바꿀지 (T-131 D4)", () => {
  it("C4-1 pid 있음 · 활동 0/0 → restart (유일한 재시작 칸)", () => {
    expect(decideIncompatible({ pid: PID, activity: idle })).toEqual({ action: "restart", pid: PID });
  });

  it("C4-2 진행 중인 run 이 있으면 busy — 활동을 함께 싣는다", () => {
    const activity = { activeRuns: 1, clients: 0 };
    expect(decideIncompatible({ pid: PID, activity })).toEqual({ action: "inform", why: "busy", activity });
  });

  it("C4-3 다른 연결이 있으면 busy", () => {
    const activity = { activeRuns: 0, clients: 1 };
    expect(decideIncompatible({ pid: PID, activity })).toEqual({ action: "inform", why: "busy", activity });
  });

  it("C4-4 활동을 알 수 없으면(옛 빌드) unknown-activity — 바쁜 것으로 본다", () => {
    expect(decideIncompatible({ pid: PID })).toEqual({ action: "inform", why: "unknown-activity" });
  });

  it("C4-5 pid 파일의 프로세스가 없으면 0/0 이어도 not-ours", () => {
    expect(decideIncompatible({ activity: idle })).toEqual({ action: "inform", why: "not-ours" });
  });

  it("C4-6 pid 없음이 다른 이유보다 앞선다", () => {
    expect(decideIncompatible({})).toEqual({ action: "inform", why: "not-ours" });
    expect(decideIncompatible({ activity: { activeRuns: 2, clients: 3 } })).toEqual({ action: "inform", why: "not-ours" });
  });

  it("C4-7 같은 입력이면 같은 출력이고 입력을 바꾸지 않는다", () => {
    const input: IncompatibleGatewayInput = Object.freeze({ pid: PID, activity: Object.freeze({ activeRuns: 0, clients: 0 }) });
    expect(decideIncompatible(input)).toEqual(decideIncompatible(input));
    expect(input).toEqual({ pid: PID, activity: { activeRuns: 0, clients: 0 } });
  });
});
