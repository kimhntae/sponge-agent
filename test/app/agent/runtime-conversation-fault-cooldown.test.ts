// T-1300 — 컨텍스트 초과·압축 실패는 모델 탓이 아니므로 쿨다운(markFailure)을 걸지 않는다.
// failover 판정과 오류 보고는 그대로다.
import { describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CompactionFailureError } from "../../../src/core/compaction/overflow.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

function profileStoreMock() {
  const markFailureCalls: { id: string; reason: string }[] = [];
  const store = {
    markFailureCalls,
    sortByAvailability: (ids: string[]) => [...ids],
    markSucceeded: () => undefined,
    markFailure: (id: string, reason: string) => {
      markFailureCalls.push({ id, reason });
    },
    isAvailable: vi.fn().mockReturnValue(true),
  } as unknown as ProfileStore & { markFailureCalls: { id: string; reason: string }[] };
  return store;
}

function runtimeWith(profileStore: ProfileStore, logger = new InMemoryStructuredLogger()) {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    profileStore,
  });
}

const field = (result: unknown, key: string) => (result as Record<string, unknown>)[key];

describe("SpongeAgentRuntime — 대화 탓 실패의 쿨다운 (T-1300)", () => {
  it("T-1300 컨텍스트 초과는 markFailure 를 부르지 않고 오류로 끝난다", async () => {
    const profileStore = profileStoreMock();
    const logger = new InMemoryStructuredLogger();
    const runtime = runtimeWith(profileStore, logger);
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt() {
        throw new Error("prompt is too long: 300000 tokens");
      },
    });
    const finished = await runtime.wait(runId);
    expect(field(finished, "status")).toBe("error");
    expect(profileStore.markFailureCalls).toHaveLength(0);
    const skipped = logger.snapshot().filter((e) => e.event === "agent.run.cooldown_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      level: "info",
      runId,
      model: "model-a",
      reason: "context_overflow",
      cause: "context_overflow",
    });
  });

  it("T-1300 압축 실패는 markFailure 를 부르지 않고 다음 후보로 넘어간다", async () => {
    const profileStore = profileStoreMock();
    const runtime = runtimeWith(profileStore);
    const tried: string[] = [];
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model }) {
        tried.push(model);
        if (model === "model-a") throw new CompactionFailureError("summary call failed");
        return { assistantText: "ok" };
      },
    });
    const finished = await runtime.wait(runId);
    expect(field(finished, "status")).toBe("complete");
    expect(tried).toEqual(["model-a", "model-b"]);
    expect(profileStore.markFailureCalls).toHaveLength(0);
  });

  it("T-1300 다른 실패(네트워크)는 여전히 markFailure 1회", async () => {
    const profileStore = profileStoreMock();
    const runtime = runtimeWith(profileStore);
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a"],
      maxAttempts: 1,
      async runAttempt() {
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
    });
    await runtime.wait(runId);
    expect(profileStore.markFailureCalls).toHaveLength(1);
  });
});
