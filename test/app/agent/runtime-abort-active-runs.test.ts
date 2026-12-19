/**
 * T-1230 — `abortActiveRuns`: Gateway 종료의 drain 이 진행 중 run 을 한꺼번에 거둔다.
 * 끝난 run 은 `run.aborted` 로 닫히고(이유는 외부 계약의 `aborted`), 다 못 거둔 수는 `unfinished` 로 돌아온다.
 * "abort 를 무시하는 run" 은 lane 작업 없이 run 저장소에 직접 만든 진행 중 기록으로 흉내 낸다 — 마감할 실행기가 없다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

function assemble() {
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const aborted = (runId: string) => events.filter((e) => e.runId === runId && e.stream === "run.aborted");
  const logs = (event: string) => (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);
  return { runtime, events, aborted, logs };
}

/** A run whose attempt never returns on its own — only the abort ends it. */
function startHanging(runtime: SpongeAgentRuntime, sessionKey: string, onAttempt: () => void = () => {}) {
  return runtime.run({
    sessionKey,
    message: "hang",
    async runAttempt() {
      onAttempt();
      return await new Promise<never>(() => {});
    },
  }).runId;
}

/** A streaming record with no executor behind it: the abort signal reaches nothing that would close it. */
function addDeafRun(runtime: SpongeAgentRuntime, runId: string, sessionKey: string) {
  const record = runtime.runStore.createRun({
    runId,
    sessionId: `conv-${runId}`,
    sessionKey: normalizeStoreSessionKey(sessionKey),
    message: "deaf",
    acceptedAt: new Date().toISOString(),
    abortController: new AbortController(),
  });
  record.status = "streaming";
  return record;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe("SpongeAgentRuntime.abortActiveRuns (T-1230)", () => {
  it("AA-1 진행 중 run 은 run.aborted(이유 aborted)로 끝나고 agent.run.aborted 가 한 줄", async () => {
    const t = assemble();
    const runId = startHanging(t.runtime, "project:main:cli:a");
    await tick();

    const result = await t.runtime.abortActiveRuns("shutdown", { waitMs: 200 });

    expect(result).toEqual({ aborted: 1, unfinished: 0 });
    expect(t.aborted(runId)).toHaveLength(1);
    expect(t.aborted(runId)[0]?.data).toMatchObject({ reason: "aborted" });
    expect(t.logs("agent.run.aborted").filter((e) => e["runId"] === runId)).toHaveLength(1);
  });

  it("AA-2 같은 대화의 진행 중 1 + 레인 대기 1 — 둘 다 끝나고, 대기하던 run 은 시도 없이 끝난다", async () => {
    const t = assemble();
    let attempts = 0;
    const first = startHanging(t.runtime, "project:main:cli:a", () => (attempts += 1));
    const queued = startHanging(t.runtime, "project:main:cli:a", () => (attempts += 1));
    await tick();
    expect(attempts).toBe(1);

    const result = await t.runtime.abortActiveRuns("shutdown", { waitMs: 200 });
    await tick();

    expect(result).toEqual({ aborted: 2, unfinished: 0 });
    expect(t.aborted(first)).toHaveLength(1);
    expect(t.aborted(queued)).toHaveLength(1);
    expect(attempts).toBe(1);
  });

  it("AA-3 활성 run 이 없으면 바로 { 0, 0 } 이고 abort_all 은 한 줄", async () => {
    const t = assemble();
    await expect(t.runtime.abortActiveRuns("shutdown", { waitMs: 200 })).resolves.toEqual({ aborted: 0, unfinished: 0 });
    expect(t.logs("agent.run.abort_all")).toEqual([expect.objectContaining({ aborted: 0, unfinished: 0 })]);
  });

  it("AA-4 abort 로 끝나지 않는 run 이 있어도 waitMs 뒤 돌아오고 unfinished 로 센다", async () => {
    const t = assemble();
    addDeafRun(t.runtime, "deaf", "project:main:cli:a");
    const started = Date.now();
    const result = await t.runtime.abortActiveRuns("shutdown", { waitMs: 30 });
    expect(result).toEqual({ aborted: 1, unfinished: 1 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("AA-5 끝나지 않는 run 셋의 대기는 병렬 — 시계를 waitMs 한 번만 넘겨도 돌아온다", async () => {
    vi.useFakeTimers();
    const t = assemble();
    for (const id of ["a", "b", "c"]) addDeafRun(t.runtime, id, `project:main:cli:${id}`);
    let result: { aborted: number; unfinished: number } | undefined;
    void t.runtime.abortActiveRuns("shutdown", { waitMs: 500 }).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(result).toEqual({ aborted: 3, unfinished: 3 });
  });

  it("AA-6 agent.run.abort_all 은 정확히 한 줄 — reason 은 호출자의 것", async () => {
    const t = assemble();
    startHanging(t.runtime, "project:main:cli:a");
    await tick();
    await t.runtime.abortActiveRuns("shutdown", { waitMs: 200 });
    expect(t.logs("agent.run.abort_all")).toEqual([expect.objectContaining({ reason: "shutdown", aborted: 1, unfinished: 0 })]);
  });

  it("AA-7 run.aborted 의 이유는 aborted·timeout 뿐 — shutdown 이 외부 계약에 새지 않는다", async () => {
    const t = assemble();
    startHanging(t.runtime, "project:main:cli:a");
    startHanging(t.runtime, "project:main:cli:b");
    await tick();
    await t.runtime.abortActiveRuns("shutdown", { waitMs: 200 });
    const reasons = t.events.filter((e) => e.stream === "run.aborted").map((e) => (e.data as { reason?: string }).reason);
    expect(reasons).toHaveLength(2);
    for (const reason of reasons) expect(["aborted", "timeout"]).toContain(reason);
  });
});
