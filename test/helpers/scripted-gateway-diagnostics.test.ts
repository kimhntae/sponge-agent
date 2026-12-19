/** 완료하지 못한 run 의 실패 문구 (T-1498) — 사실을 넣어 본다. 실제 조립은 `test/e2e/run-failure-diagnostics.e2e.test.ts`. */
import { describe, expect, it } from "vitest";
import type { LogEntry } from "../../src/platform/observability/structured-logger.js";
import { assertRunCompleted, assertRunEndedAs, type RunOutcomeFacts } from "./scripted-gateway-diagnostics.js";

const RUN = "run-1";
const START = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(START + ms).toISOString();
const log = (ms: number, event: string, fields: Record<string, unknown> = {}): LogEntry => ({ at: iso(ms), level: "info", event, ...fields });
const accepted = (runId = RUN, ms = 0): LogEntry => log(ms, "agent.run.accepted", { runId });

function failureMessage(facts: Partial<RunOutcomeFacts>): string {
  try {
    assertRunCompleted({
      runId: RUN,
      waited: { ok: true, payload: { runId: RUN, status: "timeout" } },
      requestCount: 1,
      judgedAt: iso(30_000),
      logSources: [],
      ...facts,
    });
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("던지지 않았다");
}

describe("assertRunCompleted (T-1498)", () => {
  it("DG-A1 완료한 run 은 던지지 않고 로그도 읽지 않는다", () => {
    let reads = 0;
    const source = (): never => {
      reads += 1;
      throw new Error("읽으면 안 된다");
    };
    expect(() =>
      assertRunCompleted({
        runId: RUN,
        waited: { ok: true, payload: { runId: RUN, status: "ok" } },
        requestCount: 0,
        judgedAt: iso(0),
        logSources: [source],
      }),
    ).not.toThrow();
    expect(reads).toBe(0);
  });

  it("DG-A2 runId·상태·응답 전체·요청 수를 싣는다", () => {
    const waited = { ok: true, payload: { runId: RUN, status: "timeout", startedAt: iso(1), endedAt: iso(30_000), summary: "run timed out" } };
    const message = failureMessage({ waited, requestCount: 3 });
    expect(message).toContain(RUN);
    expect(message).toContain("상태 timeout");
    expect(message).toContain(JSON.stringify(waited));
    expect(message).toContain("모델 요청 3건");
  });

  it.each([
    ["오류 응답", { ok: false, error: { code: "UNAVAILABLE", message: "gateway gone" } }],
    ["오류 응답에 상태가 섞여 있다", { ok: false, payload: { status: "ok" } }],
    ["상태가 없는 응답", { ok: true, payload: { runId: RUN } }],
  ])("DG-A3 %s — '상태 없음' 과 응답 전체", (_label, waited) => {
    const message = failureMessage({ waited });
    expect(message).toContain("상태 없음");
    expect(message).toContain(JSON.stringify(waited));
  });

  it("DG-A4 accepted 부터 다섯 접두어의 기록만, 기록 순서대로 걸린 시간과 함께 싣고 판정 시각으로 끝난다", () => {
    const message = failureMessage({
      logSources: [
        () => [
          log(-500, "provider.ttft", { marker: "before-accepted" }),
          accepted(),
          log(10, "gateway.x", { marker: "other-prefix" }),
          log(900, "provider.ttft", { ttftMs: 880 }),
          log(1_200, "bash.shell.created", { sessionKey: "s" }),
          log(1_300, "project.skeleton_point.copied", { files: 1 }),
          log(1_400, "tool.executed", { tool: "bash", long: "x".repeat(300) }),
        ],
      ],
    });
    expect(message).not.toContain("before-accepted");
    expect(message).not.toContain("other-prefix");
    const long = JSON.stringify({ tool: "bash", long: "x".repeat(300) }).slice(0, 200);
    expect(message.split("\n").slice(-6)).toEqual([
      `+0ms ${iso(0)} agent.run.accepted {"runId":"${RUN}"}`,
      `+900ms ${iso(900)} provider.ttft {"ttftMs":880}`,
      `+1200ms ${iso(1_200)} bash.shell.created {"sessionKey":"s"}`,
      `+1300ms ${iso(1_300)} project.skeleton_point.copied {"files":1}`,
      `+1400ms ${iso(1_400)} tool.executed ${long}`,
      `+30000ms ${iso(30_000)} 판정`,
    ]);
  });

  it("DG-A5 앱이 둘이면 이 run 을 받은 앱의 기록만 싣는다", () => {
    const message = failureMessage({
      logSources: [
        () => [accepted("run-other"), log(5, "bash.exec.start", { command: "other-app" })],
        () => [accepted(), log(5, "bash.exec.start", { command: "this-app" })],
      ],
    });
    expect(message).toContain("this-app");
    expect(message).not.toContain("other-app");
    expect(message).not.toContain("run-other");
  });

  it.each([
    ["앱이 없다", []],
    ["다른 run 의 기록만 있다", [() => [accepted("run-other")]]],
  ])("DG-A6 %s — 기록을 찾지 못했다고 쓰고 상태·요청 수는 남긴다", (_label, logSources) => {
    const message = failureMessage({ logSources });
    expect(message).toContain("이 run 의 기록을 찾지 못했다");
    expect(message).toContain("상태 timeout");
    expect(message).toContain("모델 요청 1건");
    expect(message).toContain("agent.wait 응답: {");
    expect(message).not.toContain("run-other");
  });

  it("DG-A7 기록을 읽다 던진 앱이 있어도 원래 실패를 내고, 그 오류와 읽은 앱의 기록을 함께 싣는다", () => {
    const broken = (): never => {
      throw new Error("fileLog 로 띄운 기동");
    };
    const mixed = failureMessage({ logSources: [broken, () => [accepted(), log(5, "bash.exec.start", { command: "readable" })]] });
    expect(mixed).toContain("fileLog 로 띄운 기동");
    expect(mixed).toContain("readable");

    const none = failureMessage({ logSources: [broken, broken] });
    expect(none).toContain("상태 timeout");
    expect(none).toContain("모델 요청 1건");
    expect(none).toContain("fileLog 로 띄운 기동");
  });

  it("DG-A7 JSON 으로 못 옮기는 필드가 있어도 원래 실패를 낸다", () => {
    const message = failureMessage({ logSources: [() => [accepted(), log(5, "tool.executed", { size: 1n })]] });
    expect(message).toContain("상태 timeout");
    expect(message).toContain("+5ms");
  });

  it("DG-A8 겹친 다른 run 의 기록은 runId 와 함께 남고, runId 없는 bash 기록도 빠지지 않는다", () => {
    const message = failureMessage({
      logSources: [
        () => [accepted(), log(5, "agent.run.started", { runId: "run-2" }), log(6, "bash.exec.start", { sessionKey: "seat-2" })],
      ],
    });
    expect(message).toContain(`agent.run.started {"runId":"run-2"}`);
    expect(message).toContain(`bash.exec.start {"sessionKey":"seat-2"}`);
  });
});

describe("assertRunEndedAs (T-1805)", () => {
  const ended = (payload: Record<string, unknown>) => ({
    runId: RUN,
    waited: { ok: true, payload: { runId: RUN, ...payload } },
    judgedAt: iso(15_000),
    logSources: [() => [accepted(), log(900, "provider.ttft", { ttftMs: 880 })]],
  });
  const EXPECTED = { status: "error", errorIncludes: "401" } as const;

  it("DG-E1 상태와 이유가 맞으면 던지지 않는다", () => {
    expect(() => assertRunEndedAs(ended({ status: "error", error: "Anthropic 401 invalid x-api-key" }), EXPECTED)).not.toThrow();
  });

  it("DG-E2 기대와 다른 상태면 던진다 — 예상·실제 상태, 응답 전체, 타임라인을 싣는다", () => {
    const facts = ended({ status: "ok" });
    expect(() => assertRunEndedAs(facts, EXPECTED)).toThrow();
    let message = "";
    try {
      assertRunEndedAs(facts, EXPECTED);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(RUN);
    expect(message).toContain('예상 error (이유에 "401")');
    expect(message).toContain("상태 ok");
    expect(message).toContain(JSON.stringify(facts.waited));
    expect(message).toContain("provider.ttft");
    expect(message).toContain("판정");
  });

  it("DG-E3 상태는 맞아도 이유에 기대한 글자가 없으면 던진다", () => {
    expect(() => assertRunEndedAs(ended({ status: "error", error: "No executor registered for provider" }), EXPECTED)).toThrow(
      /이유 No executor/,
    );
  });

  it("DG-E4 이유를 기대했는데 `error` 가 없으면 던진다", () => {
    expect(() => assertRunEndedAs(ended({ status: "error" }), EXPECTED)).toThrow(/이유 없음/);
  });

  it("DG-E5 이유를 기대하지 않으면 상태만 본다", () => {
    expect(() => assertRunEndedAs(ended({ status: "error" }), { status: "error" })).not.toThrow();
  });

  it("DG-E6 오류 응답(상태 없음)은 어떤 기대 상태와도 맞지 않는다", () => {
    const facts = { ...ended({}), waited: { ok: false, error: { code: "UNAVAILABLE", message: "gateway gone" } } };
    expect(() => assertRunEndedAs(facts, { status: "error" })).toThrow(/상태 없음/);
  });
});
