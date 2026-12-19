// T-1279 — 잠듦·깬 직후의 실패는 모델에 쿨다운을 걸지 않는다 (journal 20261113_t1279-wake-cooldown, design §5 C7~C10).
// 가짜 깨어남 신호: 단조 시계 `now` 와 잠듦 목록을 테스트가 직접 움직인다.
import { describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { WakeSignal } from "../../../src/platform/clock/wake-signal.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const SEC = 1_000;

type FakeWake = Pick<WakeSignal, "sleptBetween" | "awakeSinceWakeMs" | "nowMs"> & {
  advance(ms: number): void;
  sleep(ms: number): void;
};

/** `sleep(ms)` adds a closed sleep ending now and marks a wake now; `advance(ms)` is awake time. */
function fakeWake(initialAwakeSinceWakeMs = Infinity): FakeWake {
  let now = 1_000_000;
  let lastWake = initialAwakeSinceWakeMs === Infinity ? null : now - initialAwakeSinceWakeMs;
  const sleeps: { startMs: number; endMs: number }[] = [];
  return {
    nowMs: () => now,
    sleptBetween: (from, to) =>
      sleeps.reduce((sum, s) => sum + Math.max(0, Math.min(s.endMs, to) - Math.max(s.startMs, from)), 0),
    awakeSinceWakeMs: () => (lastWake === null ? Infinity : now - lastWake),
    advance(ms) {
      now += ms;
    },
    sleep(ms) {
      sleeps.push({ startMs: now, endMs: now + ms });
      now += ms;
      lastWake = now;
    },
  };
}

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

function runtimeWith(options: { wake?: FakeWake; logger?: InMemoryStructuredLogger; profileStore: ProfileStore }) {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: options.logger ?? new InMemoryStructuredLogger(),
    profileStore: options.profileStore,
    ...(options.wake ? { wake: options.wake } : {}),
  });
}

const field = (result: unknown, key: string) => (result as Record<string, unknown>)[key];

function networkError(): Error {
  const err = new Error("socket hang up");
  (err as unknown as Record<string, unknown>)["code"] = "ECONNRESET";
  return err;
}

describe("SpongeAgentRuntime — 깬 직후 실패의 쿨다운 (T-1279)", () => {
  it("C7 wake 를 주입하지 않으면 실패마다 markFailure 1회 (지금 동작)", async () => {
    const profileStore = profileStoreMock();
    const runtime = runtimeWith({ profileStore });
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a"],
      maxAttempts: 1,
      async runAttempt() {
        throw networkError();
      },
    });
    await runtime.wait(runId);
    expect(profileStore.markFailureCalls).toHaveLength(1);
    expect(profileStore.markFailureCalls[0]!.id).toBe("model-a");
  });

  it("C7b wake 가 있어도 잠듦 없고 깬 적 없으면 markFailure 1회", async () => {
    const profileStore = profileStoreMock();
    const wake = fakeWake();
    const runtime = runtimeWith({ profileStore, wake });
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a"],
      maxAttempts: 1,
      async runAttempt() {
        wake.advance(5 * SEC);
        throw networkError();
      },
    });
    await runtime.wait(runId);
    expect(profileStore.markFailureCalls).toHaveLength(1);
  });

  it("C8 시도 중 잠듦 → 쿨다운만 건너뛰고 fallback 으로 넘어가 성공한다", async () => {
    const profileStore = profileStoreMock();
    const wake = fakeWake();
    const runtime = runtimeWith({ profileStore, wake });
    const tried: string[] = [];
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model }) {
        tried.push(model);
        if (model === "model-a") {
          wake.advance(2 * SEC);
          wake.sleep(3_600 * SEC);
          throw networkError();
        }
        return { assistantText: "ok" };
      },
    });
    const finished = await runtime.wait(runId);
    expect(field(finished, "status")).toBe("complete");
    expect(field(finished, "modelTrace")).toEqual(["model-a", "model-b"]);
    expect(tried).toEqual(["model-a", "model-b"]);
    expect(profileStore.markFailureCalls).toHaveLength(0);
  });

  it("C8b 모든 후보가 실패하면 오류 보고는 wake 가 없을 때와 같다", async () => {
    const attempt = (wake?: FakeWake) =>
      async function runAttempt(): Promise<never> {
        wake?.sleep(60 * SEC);
        throw networkError();
      };
    const plain = runtimeWith({ profileStore: profileStoreMock() });
    const p = plain.run({ message: "m", models: ["model-a", "model-b"], maxAttempts: 2, runAttempt: attempt() });
    const plainFinished = await plain.wait(p.runId);

    const wake = fakeWake();
    const profileStore = profileStoreMock();
    const woke = runtimeWith({ profileStore, wake });
    const w = woke.run({ message: "m", models: ["model-a", "model-b"], maxAttempts: 2, runAttempt: attempt(wake) });
    const wokeFinished = await woke.wait(w.runId);

    expect(field(wokeFinished, "status")).toBe(field(plainFinished, "status"));
    expect(field(wokeFinished, "error")).toBe(field(plainFinished, "error"));
    expect(field(wokeFinished, "modelTrace")).toEqual(["model-a", "model-b"]);
    expect(profileStore.markFailureCalls).toHaveLength(0);
  });

  it("C9 건너뛰면 agent.run.cooldown_skipped 한 줄 — billing 도 같다", async () => {
    const logger = new InMemoryStructuredLogger();
    const profileStore = profileStoreMock();
    const wake = fakeWake(10 * SEC); // woke 10 s ago, nothing slept during the attempt
    const runtime = runtimeWith({ profileStore, wake, logger });
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a"],
      maxAttempts: 1,
      async runAttempt() {
        wake.advance(SEC);
        const err = new Error("billing error");
        (err as unknown as Record<string, unknown>)["status"] = 402;
        throw err;
      },
    });
    await runtime.wait(runId);
    expect(profileStore.markFailureCalls).toHaveLength(0);
    const skipped = logger.snapshot().filter((e) => e.event === "agent.run.cooldown_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      level: "info",
      runId,
      model: "model-a",
      reason: "billing",
      sleptMs: 0,
      awakeSinceWakeMs: 11 * SEC,
    });
  });

  it("C10 앞 시도의 잠듦은 뒤 시도의 실패를 면제하지 않는다", async () => {
    const profileStore = profileStoreMock();
    const wake = fakeWake();
    const runtime = runtimeWith({ profileStore, wake });
    const { runId } = runtime.run({
      message: "m",
      models: ["model-a", "model-b"],
      maxAttempts: 2,
      async runAttempt({ model }) {
        if (model === "model-a") {
          wake.sleep(600 * SEC);
          throw networkError();
        }
        wake.advance(100 * SEC); // past STABLE_WAKE_MS, no sleep inside this attempt
        throw networkError();
      },
    });
    await runtime.wait(runId);
    expect(profileStore.markFailureCalls.map((c) => c.id)).toEqual(["model-b"]);
  });
});
