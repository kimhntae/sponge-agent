/**
 * T-1242 RV — RunView: 소켓·요청 없이 agent 이벤트 순서만으로 어느 run 을 그리는지 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { RunView, type RunViewCallbacks } from "../../../../src/adapters/channels/cli/run-view.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import type { RuntimeStream } from "../../../../src/contracts/runtime-events.js";
import type { StructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

function recorder() {
  const calls: string[] = [];
  const cb: RunViewCallbacks = {
    onRunStart: (runId) => calls.push(`start:${runId}`),
    onForeignRunStart: (runId, input) => calls.push(`foreign:${runId}:${input ?? ""}`),
    onForeignRunLeft: (runId) => calls.push(`left:${runId}`),
    onChunk: (delta, full) => calls.push(`chunk:${delta}:${full}`),
    onToolStart: (runId) => calls.push(`toolStart:${runId}`),
    onToolDone: (runId) => calls.push(`toolDone:${runId}`),
    onRunEnd: (runId, status, _summary, error) => calls.push(`onRunEnd:${runId}:${status}${error !== undefined ? `:${error}` : ""}`),
    onThinkingDone: () => calls.push("onThinkingDone"),
    onNotice: (kind) => calls.push(`notice:${kind}`),
    onRecentConversation: (m) => calls.push(`recent:${m.length}`),
    onOwnRunSkillDrafts: (names) => calls.push(`onOwnRunSkillDrafts:${names.join(",")}`),
  };
  return { cb, calls };
}

function setup(locale: "ko" | "en" = "ko") {
  const r = recorder();
  const warn = vi.fn();
  let current: RunViewCallbacks = r.cb;
  const logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as StructuredLogger;
  const view = new RunView({
    callbacks: () => current,
    logger: () => logger,
    unknownRunError: cliText(locale).connection.runFailedUnknown,
  });
  const ev = (stream: RuntimeStream, runId: string, data: unknown = {}) => view.handleAgentEvent(current, stream, runId, data);
  return { view, ev, calls: r.calls, warn, swap: (next: RunViewCallbacks) => { current = next; } };
}

describe("RunView (T-1242)", () => {
  it("RV-1 내 run 의 시작·청크·끝이 전달된다", () => {
    const t = setup();
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("chunk", "r1", { delta: "가" });
    t.ev("chunk", "r1", { delta: "나" });
    t.ev("run.completed", "r1", {});
    expect(t.calls).toEqual(["start:r1", "chunk:가:가", "chunk:나:가나", "onThinkingDone", "onRunEnd:r1:completed"]);
  });

  it("RV-2 보는 run 이 있을 때 다른 run 의 조각은 0회", () => {
    const t = setup();
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("chunk", "r2", { delta: "x" });
    t.ev("tool.start", "r2", { toolUseId: "u", toolName: "bash" });
    expect(t.calls).toEqual(["start:r1"]);
  });

  it("RV-3 join 한 run 은 따라가고, leaveForeign 뒤에는 0회", () => {
    const t = setup();
    t.view.join([], "r2", undefined);
    t.ev("chunk", "r2", { delta: "a" });
    t.view.leaveForeign();
    t.ev("chunk", "r2", { delta: "b" });
    t.ev("run.completed", "r2", {});
    expect(t.calls).toEqual(["foreign:r2:", "chunk:a:a", "left:r2"]);
  });

  it("RV-4 끝난 run 의 늦은 청크는 0회, 그 run 을 join 하지 않는다", () => {
    const t = setup();
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("run.aborted", "r1");
    t.calls.length = 0;
    t.view.join([], "r1", undefined);
    expect(t.calls).toEqual([]);
  });

  it("RV-5 끝난 run 은 최근 32개까지 기억한다", () => {
    const t = setup();
    for (let i = 0; i < 33; i++) {
      t.ev("run.started", `r${i}`);
      t.ev("run.completed", `r${i}`, {});
    }
    t.calls.length = 0;
    t.view.join([], "r0", undefined);
    expect(t.calls).toEqual(["foreign:r0:"]);
    const u = setup();
    for (let i = 0; i < 33; i++) {
      u.ev("run.started", `r${i}`);
      u.ev("run.completed", `r${i}`, {});
    }
    u.calls.length = 0;
    for (let i = 1; i < 33; i++) u.view.join([], `r${i}`, undefined);
    expect(u.calls).toEqual([]);
  });

  it("RV-6 초안이 있는 내 run 의 끝 순서 — thinking → 끝 → 초안", () => {
    const t = setup();
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("notice", "r1", { kind: "skill.draft", message: "m", skillDraft: { name: "a" } });
    t.ev("notice", "r1", { kind: "skill.draft", message: "m", skillDraft: { name: "a" } });
    t.calls.length = 0;
    t.ev("run.completed", "r1", {});
    expect(t.calls).toEqual(["onThinkingDone", "onRunEnd:r1:completed", "onOwnRunSkillDrafts:a"]);
  });

  it("RV-7 검증 실패는 run·스트림마다 한 번만 로그", () => {
    const t = setup();
    t.ev("run.started", "r1");
    for (let i = 0; i < 3; i++) t.ev("chunk", "r1", { nope: true });
    expect(t.warn).toHaveBeenCalledExactlyOnceWith("cli.ws.event_payload_rejected", { stream: "chunk", runId: "r1" });
  });

  it("RV-8 연결이 끊긴 run 은 버려져 다시 join 되지 않고 조각도 섞이지 않는다", () => {
    const t = setup();
    t.ev("run.started", "r1");
    t.ev("chunk", "r1", { delta: "옛" });
    t.view.connectionClosed();
    t.calls.length = 0;
    t.view.join([], "r1", undefined);
    t.ev("chunk", "r1", { delta: "새" });
    expect(t.calls).toEqual([]);
    t.ev("run.started", "r2");
    t.ev("chunk", "r2", { delta: "새" });
    expect(t.calls).toEqual(["foreign:r2:", "chunk:새:새"]);
  });

  it("RV-9 getter 가 돌려주는 콜백이 바뀌면 새 콜백만 불린다", () => {
    const t = setup();
    const next = recorder();
    t.swap(next.cb);
    t.view.join([{ role: "user", text: "x", runId: "r0" }], undefined, undefined);
    expect(next.calls).toEqual(["recent:1"]);
    expect(t.calls).toEqual([]);
  });

  it.each<["ko" | "en", unknown, string]>([
    ["ko", {}, "알 수 없는 오류"],
    ["en", {}, "unknown error"],
    ["ko", { phase: "error", message: "boom" }, "boom"],
  ])("RV-10 run.failed 본문 — %s %j → %s", (locale, data, error) => {
    const t = setup(locale);
    t.ev("run.started", "r1");
    t.ev("run.failed", "r1", data);
    expect(t.calls.at(-1)).toBe(`onRunEnd:r1:failed:${error}`);
  });
});

describe("RunView — 새 시도의 답은 처음부터 (T-1282)", () => {
  const withRestart = (t: ReturnType<typeof setup>) => {
    const base = recorder();
    const calls = base.calls;
    t.swap({ ...base.cb, onAttemptRestart: (runId) => calls.push(`restart:${runId}`) });
    return calls;
  };

  it("T-1282 attempt.start attempt=2 는 버퍼를 비우고 onAttemptRestart(runId) — 다음 chunk 는 새 시도 글만", () => {
    const t = setup();
    const calls = withRestart(t);
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("lifecycle", "r1", { phase: "attempt.start", attempt: 1, model: "m1" });
    t.ev("chunk", "r1", { delta: "old" });
    t.ev("lifecycle", "r1", { phase: "attempt.start", attempt: 2, model: "m2" });
    t.ev("chunk", "r1", { delta: "new" });
    expect(calls).toEqual(["start:r1", "chunk:old:old", "restart:r1", "chunk:new:new"]);
  });

  it("T-1282 attempt=1 과 다른 lifecycle 단계는 무시한다", () => {
    const t = setup();
    const calls = withRestart(t);
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("chunk", "r1", { delta: "a" });
    t.ev("lifecycle", "r1", { phase: "attempt.start", attempt: 1, model: "m1" });
    t.ev("lifecycle", "r1", { phase: "attempt.error", attempt: 1, model: "m1", message: "x" });
    t.ev("chunk", "r1", { delta: "b" });
    expect(calls).toEqual(["start:r1", "chunk:a:a", "chunk:b:ab"]);
  });

  it("T-1282 다른 run·버려진 run 의 attempt.start 는 onAttemptRestart 를 부르지 않고 보는 run 의 버퍼도 그대로", () => {
    const t = setup();
    const calls = withRestart(t);
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("chunk", "r1", { delta: "a" });
    t.ev("lifecycle", "r2", { phase: "attempt.start", attempt: 2, model: "m2" });
    t.ev("chunk", "r1", { delta: "b" });
    expect(calls).toEqual(["start:r1", "chunk:a:a", "chunk:b:ab"]);
  });

  it("T-1282 onAttemptRestart 가 없는 콜백에서도 throw 없이 버퍼만 비운다", () => {
    const t = setup();
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    t.ev("chunk", "r1", { delta: "old" });
    expect(() => t.ev("lifecycle", "r1", { phase: "attempt.start", attempt: 2, model: "m2" })).not.toThrow();
    t.ev("chunk", "r1", { delta: "new" });
    expect(t.calls).toEqual(["start:r1", "chunk:old:old", "chunk:new:new"]);
  });

  it("T-1437 C6 자동 압축 실패 notice 가 kind·문구·severity 그대로 onNotice 로 한 번 간다", () => {
    const t = setup();
    const seen: unknown[][] = [];
    t.swap({ ...recorder().cb, onNotice: (...args) => seen.push(args) });
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    const message = "요약 호출이 실패했습니다(timeout) — 기존 대화를 그대로 두었습니다";
    t.ev("notice", "r1", { kind: "compaction.failed", message, severity: "warning" });
    expect(seen).toEqual([["compaction.failed", message, { severity: "warning" }]]);
  });
});

describe("RunView — 답 뒤의 알림 표시 (T-2428)", () => {
  function noticed() {
    const t = setup();
    const seen: Array<{ kind: string; options: object | undefined }> = [];
    t.swap({ ...recorder().cb, onNotice: (kind, _message, options) => seen.push({ kind, options }) });
    const notice = (runId: string, kind: string, extra: object = {}) => t.ev("notice", runId, { kind, message: "글", ...extra });
    const answer = (runId: string) => t.ev("assistant", runId, { phase: "message", attempt: 1, model: "m", text: "답" });
    t.view.markOwn("r1");
    t.ev("run.started", "r1");
    return { ...t, seen, notice, answer };
  }

  it.each(["model.substituted", "model.restored", "answer-cut-off", "pictures.unseen", "pdf.unseen", "compaction.failed"])(
    "V1 assistant 뒤의 %s 는 afterAnswer 를 달고 바로 전달된다",
    (kind) => {
      const t = noticed();
      t.answer("r1");
      t.notice("r1", kind, { severity: "warning" });
      t.notice("r1", kind);
      expect(t.seen).toEqual([
        { kind, options: { severity: "warning", afterAnswer: true } },
        { kind, options: { afterAnswer: true } },
      ]);
    },
  );

  it("V2 assistant 전의 failover·도구 알림에는 afterAnswer 키가 없다", () => {
    const t = noticed();
    t.ev("chunk", "r1", { delta: "흐르는 글" });
    t.notice("r1", "failover");
    t.notice("r1", "cron.registered", { toolResultText: "줄" });
    expect(t.seen).toHaveLength(2);
    for (const { options } of t.seen) expect(options).not.toHaveProperty("afterAnswer");
  });

  it("V3 새 attempt 가 시작되면 앞 attempt 의 답은 치지 않는다", () => {
    const t = noticed();
    t.answer("r1");
    t.ev("lifecycle", "r1", { phase: "attempt.start", attempt: 2, model: "m2" });
    t.notice("r1", "failover");
    t.answer("r1");
    t.notice("r1", "model.substituted");
    expect(t.seen[0]!.options).not.toHaveProperty("afterAnswer");
    expect(t.seen[1]!.options).toEqual({ afterAnswer: true });
  });

  it.each(["run.completed", "run.failed"] as const)("V4 %s 뒤 다음 run 의 알림은 그 run 의 답을 기다린다", (end) => {
    const t = noticed();
    t.answer("r1");
    t.ev(end, "r1", {});
    t.view.markOwn("r2");
    t.ev("run.started", "r2");
    t.notice("r2", "failover");
    expect(t.seen[0]!.options).not.toHaveProperty("afterAnswer");
  });

  it("V5 다른 run 의 assistant 는 보고 있는 run 의 알림에 영향이 없다", () => {
    const t = noticed();
    t.answer("r2");
    t.notice("r1", "failover");
    expect(t.seen[0]!.options).not.toHaveProperty("afterAnswer");
  });
});
