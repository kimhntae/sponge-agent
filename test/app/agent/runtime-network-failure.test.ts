// T-1973 — 네트워크가 끊겨 모델 서버에 닿지 못한 실패: 같은 provider 의 다른 모델을 헛시도하지 않고, 쿨다운을 걸지 않고,
// 마지막 모델 탓이 아닌 네트워크 문장으로 끝난다. 재현한 모양은 2026-12-11 예약 실패(Anthropic API "Connection error.").
import { APIConnectionError } from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { WakeSignal } from "../../../src/platform/clock/wake-signal.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemoryRunStore } from "../../../src/app/agent/run-store.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KO = "네트워크에 연결하지 못했습니다 — 모델 서버에 닿지 않아 답을 받지 못했습니다";
const EN = "Could not connect to the network — the model server could not be reached, so there is no answer";
const SONNET = "claude-sonnet-5-5";
const HAIKU_4 = "claude-haiku-4-5";
const HAIKU_5 = "claude-haiku-5-5";
const GEMINI = "gemini-3-pro";

const offline = () => new APIConnectionError({ message: undefined });
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

type Wake = Pick<WakeSignal, "sleptBetween" | "awakeSinceWakeMs" | "nowMs">;

interface RunOptions {
  readonly models: string[];
  /** What each model does: the error it throws; a model that is absent answers. */
  readonly failures: Record<string, () => Error>;
  readonly maxAttempts?: number;
  readonly locale?: "ko" | "en";
  readonly wake?: Wake;
  readonly runStore?: InMemoryRunStore;
}

async function runWith(options: RunOptions) {
  const cooled: { id: string; reason: string }[] = [];
  const profileStore = {
    sortByAvailability: (ids: string[]) => [...ids],
    markSucceeded: () => undefined,
    markFailure: (id: string, reason: string) => cooled.push({ id, reason }),
    isAvailable: vi.fn().mockReturnValue(true),
  } as unknown as ProfileStore;
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: options.locale ?? "ko",
    logger,
    profileStore,
    ...(options.wake ? { wake: options.wake } : {}),
    ...(options.runStore ? { runStore: options.runStore } : {}),
  });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const tried: string[] = [];
  const { runId } = runtime.run({
    message: "m",
    models: options.models,
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    async runAttempt({ model }) {
      tried.push(model);
      const failure = options.failures[model];
      if (failure) throw failure();
      return { assistantText: "ok" };
    },
  });
  const result = (await runtime.wait(runId)) as { status?: string };
  const failed = events.flatMap((e) => (e.stream === "run.failed" ? [e.data] : []));
  const notices = events.flatMap((e) => (e.stream === "notice" && e.data.kind === "failover" ? [e.data] : []));
  const logged = (event: string) => logger.snapshot().filter((line) => line.event === event);
  return { runId, status: result.status, tried, cooled, failed, notices, logged };
}

describe("SpongeAgentRuntime — 연결 실패 (T-1973)", () => {
  it.each([
    ["ko", KO],
    ["en", EN],
  ] as const)("N1·N5 같은 provider 후보 셋이면 첫 실패에서 멈추고 쿨다운 없이 네트워크 문장으로 끝난다 (%s)", async (locale, text) => {
    const run = await runWith({
      locale,
      models: [SONNET, HAIKU_4, HAIKU_5],
      failures: { [SONNET]: offline, [HAIKU_4]: offline, [HAIKU_5]: offline },
    });
    expect(run.tried).toEqual([SONNET]);
    expect(run.cooled).toEqual([]);
    expect(run.status).toBe("error");
    expect(run.failed).toHaveLength(1);
    expect(run.failed[0]).toMatchObject({ message: text, errorKind: "network" });
  });

  it("N6·N11 면제한 일과 provider 원문은 로그에 남는다", async () => {
    const run = await runWith({ models: [SONNET, HAIKU_4], failures: { [SONNET]: offline } });
    const skipped = run.logged("agent.run.cooldown_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ level: "info", runId: run.runId, model: SONNET, reason: "network", cause: "network" });
    const attempts = run.logged("agent.run.attempt_error");
    expect(attempts).toHaveLength(1);
    expect(String((attempts[0] as unknown as { message: unknown }).message)).toContain("Connection error.");
    expect(attempts[0]).toMatchObject({ level: "warn", runId: run.runId, attempt: 1, model: SONNET, reason: "network" });
    expect(run.logged("agent.run.failed")[0]).toMatchObject({ errorKind: "network" });
  });

  it("N2 후보가 하나면 시도 횟수가 남아도 한 번에 끝난다", async () => {
    const run = await runWith({ models: [SONNET], maxAttempts: 3, failures: { [SONNET]: offline } });
    expect(run.tried).toEqual([SONNET]);
    expect(run.failed[0]).toMatchObject({ message: KO, errorKind: "network" });
  });

  it("N3 다른 provider 후보가 뒤에 남아 있으면 넘어가고 쿨다운은 없다", async () => {
    const run = await runWith({ models: [SONNET, HAIKU_4, GEMINI], failures: { [SONNET]: offline } });
    expect(run.status).toBe("complete");
    expect(run.tried.length).toBeGreaterThan(1);
    expect(run.failed).toEqual([]);
    expect(run.cooled).toEqual([]);
  });

  it("N3b 바로 다음이 다른 provider 면 그 후보가 답하고 알림은 하나다", async () => {
    const run = await runWith({ models: [SONNET, GEMINI], failures: { [SONNET]: offline } });
    expect(run.tried).toEqual([SONNET, GEMINI]);
    expect(run.status).toBe("complete");
    expect(run.notices).toHaveLength(1);
  });

  it("N4 다른 provider 까지 모두 닿지 않으면 요약이 아니라 네트워크 문장 하나다", async () => {
    const run = await runWith({ models: [SONNET, GEMINI], failures: { [SONNET]: offline, [GEMINI]: offline } });
    expect(run.tried).toEqual([SONNET, GEMINI]);
    expect(run.failed[0]?.message).toBe(KO);
    expect(run.failed[0]?.errorKind).toBe("network");
    expect(run.logged("agent.run.cooldown_skipped")).toHaveLength(2);
    expect(run.cooled).toEqual([]);
  });

  it("N4b 앞선 실패가 다른 종류여도 끝낸 것이 연결 실패면 네트워크 문장이다", async () => {
    const run = await runWith({ models: [GEMINI, SONNET], failures: { [GEMINI]: () => http(429), [SONNET]: offline } });
    expect(run.failed[0]).toMatchObject({ message: KO, errorKind: "network" });
    expect(run.cooled).toEqual([{ id: GEMINI, reason: "rate_limit" }]);
  });

  it("N4c 끝낸 것이 다른 종류면 후보 요약 그대로다", async () => {
    const run = await runWith({ models: [SONNET, GEMINI], failures: { [SONNET]: offline, [GEMINI]: () => http(503) } });
    expect(run.failed[0]?.message).toContain("2개 후보 전부 실패 — 마지막: ");
    expect(run.failed[0]?.errorKind).toBe("unavailable");
    expect(run.cooled).toEqual([{ id: GEMINI, reason: "unavailable" }]);
  });

  it("N7 잠듦 면제와 겹치면 로그는 한 줄이고 잠든 시간도 남는다", async () => {
    const wake: Wake = { nowMs: () => 1_000, sleptBetween: () => 5_000, awakeSinceWakeMs: () => 2_000 };
    const run = await runWith({ wake, models: [SONNET], failures: { [SONNET]: offline } });
    const skipped = run.logged("agent.run.cooldown_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ reason: "network", sleptMs: 5_000, awakeSinceWakeMs: 2_000 });
    expect(run.cooled).toEqual([]);
  });

  it.each([
    ["billing", () => http(402)],
    ["auth", () => http(401)],
    ["rate_limit", () => http(429)],
    ["unavailable", () => http(500)],
    ["timeout", () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["unknown", () => new Error("something unexpected")],
  ] as const)("N8 다른 종류(%s)는 전처럼 쿨다운이 걸리고 종류가 이벤트에 실린다", async (kind, failure) => {
    const run = await runWith({ models: [SONNET], maxAttempts: 1, failures: { [SONNET]: failure } });
    expect(run.cooled).toEqual([{ id: SONNET, reason: kind }]);
    expect(run.logged("agent.run.cooldown_skipped")).toEqual([]);
    expect(run.failed[0]?.errorKind).toBe(kind);
    expect(run.logged("agent.run.attempt_error")).toEqual([expect.objectContaining({ reason: kind })]);
  });

  it("N9 컨텍스트 초과로 끝나도 종류가 실린다", async () => {
    const run = await runWith({ models: [SONNET], maxAttempts: 1, failures: { [SONNET]: () => new Error("prompt is too long") } });
    expect(run.failed[0]?.errorKind).toBe("context_overflow");
  });

  it("N10 준비 단계의 내부 오류에는 종류 칸이 없다", async () => {
    const runStore = new InMemoryRunStore();
    const read = runStore.getSessionTranscript.bind(runStore);
    let reads = 0;
    runStore.getSessionTranscript = (sessionId) => {
      if (++reads > 1) throw new Error("disk read failed");
      return read(sessionId);
    };
    const run = await runWith({ runStore, models: [SONNET], failures: {} });
    expect(run.tried).toEqual([]);
    expect(run.failed).toHaveLength(1);
    expect(run.failed[0]).not.toHaveProperty("errorKind");
  });
});

describe("SpongeAgentRuntime — 없는 모델 (T-2042)", () => {
  const missing = () => Object.assign(new Error("404 not_found_error: model: claude-haiku-9"), { status: 404 });

  it("다음 후보로 넘어갈 때 모델 이름과 not_found 를 알린다", async () => {
    const run = await runWith({ models: ["claude-haiku-9", SONNET], failures: { "claude-haiku-9": missing } });
    expect(run.status).toBe("complete");
    expect(run.notices[0]?.message).toContain("claude-haiku-9");
    expect(run.notices[0]?.message).toContain("not_found");
  });

  it("후보가 하나면 provider 의 오류 글이 그대로 실패 문장이다", async () => {
    const run = await runWith({ models: ["claude-haiku-9"], failures: { "claude-haiku-9": missing } });
    expect(run.failed[0]).toMatchObject({ errorKind: "not_found", message: "404 not_found_error: model: claude-haiku-9" });
  });
});
