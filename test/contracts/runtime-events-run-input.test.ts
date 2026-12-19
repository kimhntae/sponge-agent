import { describe, it, expect } from "vitest";
import { parseEventData } from "../../src/contracts/runtime-events.js";

// run.started 가 그 run 의 사용자 메시지를 싣는다 (T-233) — 옛 형태와 새 형태가 모두 경계를 지난다.
describe("run.started 의 입력 줄 (T-233)", () => {
  it("E1 input 없는 옛 방출 형태도 통과한다", () => {
    expect(parseEventData("run.started", { phase: "started" })).toEqual({ phase: "started" });
  });

  it("E2 input 이 실린 run.started 는 input 을 보존해 통과한다", () => {
    expect(parseEventData("run.started", { phase: "started", input: "안녕" })).toEqual({ phase: "started", input: "안녕" });
  });

  it("E3 input 이 문자열이 아니면 거부한다", () => {
    expect(parseEventData("run.started", { phase: "started", input: 42 })).toBeUndefined();
  });
});

// run.started 가 그 run 을 낸 자리의 채널을 싣는다 (T-950 D5) — 선택 칸이라 옛 형태도 통과한다.
describe("run.started 의 채널 (T-950)", () => {
  it("P1 채널 없는 형태·telegram 채널이 실린 형태 모두 통과하고 채널을 보존한다", () => {
    expect(parseEventData("run.started", { phase: "started", input: "q" })).toEqual({ phase: "started", input: "q" });
    expect(parseEventData("run.started", { phase: "started", input: "q", channel: "telegram" })).toEqual({
      phase: "started",
      input: "q",
      channel: "telegram",
    });
  });

  it("P1 채널이 문자열이 아니면 거부한다", () => {
    expect(parseEventData("run.started", { phase: "started", channel: 3 })).toBeUndefined();
  });
});
