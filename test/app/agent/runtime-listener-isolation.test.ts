import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { HookRegistry } from "../../../src/app/hooks/hook-registry.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { NoopTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

// T-1209 — a throwing event listener must not cut a run's closing (waiters, after_run) or later listeners.

function build(options: { transcriptWriter?: NoopTranscriptWriter } = {}) {
  const logger = new InMemoryStructuredLogger();
  const afterRun: string[] = [];
  const hookRegistry = new HookRegistry(
    [
      {
        name: "after-run-recorder",
        handler: async (ctx) => {
          if (ctx.point === "after_run") afterRun.push(ctx.point);
        },
      },
    ],
    logger,
  );
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    hookRegistry,
    ...(options.transcriptWriter ? { transcriptWriter: options.transcriptWriter } : {}),
  });
  return { runtime, logger, afterRun };
}

let seq = 0;
function startRun(runtime: SpongeAgentRuntime, runAttempt: () => Promise<{ assistantText: string }>) {
  seq += 1;
  return runtime.run({ sessionKey: `project:main:listener-${seq}`, message: "hi", models: ["model-a"], runAttempt });
}

const ok = async () => ({ assistantText: "ok" });
const boom = (): never => {
  throw new Error("boom");
};

describe("runtime.emit — 리스너 격리 (T-1209)", () => {
  it("L1 던지는 리스너 뒤에 등록한 리스너도 같은 이벤트를 받는다", async () => {
    const { runtime } = build();
    const seen: RuntimeEvent[] = [];
    runtime.onEvent(boom);
    runtime.onEvent((e) => seen.push(e));
    const { runId } = startRun(runtime, ok);
    await runtime.wait(runId);
    expect(seen.filter((e) => e.runId === runId).map((e) => e.stream)).toContain("run.completed");
  });

  it("L2 가운데 리스너가 던져도 앞뒤가 모두 받고, 이후 이벤트에도 해제되지 않는다", async () => {
    const { runtime } = build();
    const before: string[] = [];
    const after: string[] = [];
    let thrown = 0;
    runtime.onEvent((e) => before.push(e.stream));
    runtime.onEvent(() => {
      thrown += 1;
      throw new Error("boom");
    });
    runtime.onEvent((e) => after.push(e.stream));
    const { runId } = startRun(runtime, ok);
    await runtime.wait(runId);
    expect(after).toEqual(before);
    expect(thrown).toBe(before.length);
    expect(thrown).toBeGreaterThan(1);
  });

  it("L3 완료: 던지는 리스너가 있어도 wait 가 풀리고 after_run 이 불린다", async () => {
    const { runtime, afterRun } = build();
    runtime.onEvent(boom);
    const { runId } = startRun(runtime, ok);
    const finished = (await runtime.wait(runId)) as Record<string, unknown>;
    expect(finished["status"]).toBe("complete");
    expect(afterRun).toHaveLength(1);
  });

  it("L4 중단: 던지는 리스너가 있어도 wait 가 풀리고 after_run 이 불린다", async () => {
    const { runtime, afterRun } = build();
    runtime.onEvent(boom);
    const { runId } = startRun(
      runtime,
      () => new Promise<never>(() => {}),
    );
    await new Promise((r) => setTimeout(r, 20));
    runtime.abort(runId, { reason: "user" });
    const finished = (await runtime.wait(runId, { timeoutMs: 2000 })) as Record<string, unknown>;
    expect(finished["status"]).toBe("aborted");
    expect(afterRun).toHaveLength(1);
  });

  it("L5 실패: 던지는 리스너가 있어도 wait 가 풀리고 after_run 이 불리며 원래 실패 원인이 남는다", async () => {
    const { runtime, afterRun } = build();
    runtime.onEvent(boom);
    const { runId } = startRun(runtime, async () => {
      throw new Error("model exploded");
    });
    const finished = (await runtime.wait(runId, { timeoutMs: 2000 })) as Record<string, unknown>;
    expect(finished["status"]).toBe("error");
    expect(finished["error"]).toBe("model exploded");
    expect(afterRun).toHaveLength(1);
  });

  it("L6 runtime.listener_error warn 에 stream·runId·오류가 실리고 던진 횟수만큼 남는다", async () => {
    const { runtime, logger } = build();
    let calls = 0;
    runtime.onEvent(() => {
      calls += 1;
      throw new Error("boom");
    });
    const { runId } = startRun(runtime, ok);
    await runtime.wait(runId);
    const entries = logger.snapshot().filter((e) => e.event === "runtime.listener_error");
    expect(entries).toHaveLength(calls);
    expect(entries.every((e) => e.level === "warn" && e["runId"] === runId && e["message"] === "boom")).toBe(true);
    expect(entries.map((e) => e["stream"])).toContain("run.completed");
  });

  it("L7 lane 태스크 예외는 agent.run.lane_task_failed error 로 남고 run 은 실패로 마감된다", async () => {
    const writer = new NoopTranscriptWriter();
    writer.append = () => {
      throw new Error("disk gone");
    };
    const { runtime, logger } = build({ transcriptWriter: writer });
    const { runId } = startRun(runtime, ok);
    const finished = (await runtime.wait(runId, { timeoutMs: 2000 })) as Record<string, unknown>;
    expect(finished["status"]).toBe("error");
    const entries = logger.snapshot().filter((e) => e.event === "agent.run.lane_task_failed");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "error", runId, message: "disk gone" });
  });

  it("L8 회귀: 던지지 않는 리스너만 있으면 새 로그 0건, 이벤트 순서가 유지된다", async () => {
    const { runtime, logger } = build();
    const streams: string[] = [];
    runtime.onEvent((e) => streams.push(e.stream));
    const { runId } = startRun(runtime, ok);
    await runtime.wait(runId);
    expect(streams.indexOf("run.started")).toBeLessThan(streams.indexOf("run.completed"));
    const names = logger.snapshot().map((e) => e.event);
    expect(names).not.toContain("runtime.listener_error");
    expect(names).not.toContain("agent.run.lane_task_failed");
  });
});
