// T-2267 — 모델 답에서 키 모양이 잡혀 멈춘 run: 다른 후보를 부르지 않고, 쿨다운 없이, 패턴 이름을 말하는 문장으로 끝난다.
// 후보를 한 번 옮긴 뒤 멈춰도 runId 는 하나고 끝 이벤트도 하나다.
import { APIConnectionError } from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { buildOnChunkWrapper } from "../../../src/adapters/providers/_common/chunk-wrapper.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CredentialMonitor } from "../../../src/app/security/credential-monitor.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { CredentialDetectedError } from "../../../src/contracts/security/monitor.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const PATTERN = "aws_access_key";
const KO = `답에 키 모양의 글(${PATTERN})이 있어 여기서 멈췄습니다`;
const EN = `Stopped here because the answer contained text shaped like a key (${PATTERN})`;
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const GEMINI = "gemini-3-pro";
/** 지어낸 키. 조각을 이어 만든다. */
const FAKE_KEY = "AKIA" + "Z7Q4".repeat(4);

const stopped = () => new CredentialDetectedError(PATTERN);
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

type Attempt = (input: AttemptInput) => void;
const throwing = (error: () => Error): Attempt => () => {
  throw error();
};

function setup(locale: "ko" | "en" = "ko") {
  const cooled: { id: string; reason: string }[] = [];
  const isCooled = (id: string) => cooled.some((c) => c.id === id);
  // 쿨다운이 걸린 후보는 실제 보관소처럼 뒤로 간다.
  const profileStore = {
    sortByAvailability: (ids: string[]) => [...ids.filter((id) => !isCooled(id)), ...ids.filter(isCooled)],
    markSucceeded: () => undefined,
    markFailure: (id: string, reason: string) => cooled.push({ id, reason }),
    isAvailable: (id: string) => !isCooled(id),
  } as unknown as ProfileStore;
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, logger, profileStore });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));

  /** `does` 에 없는 모델은 답한다. */
  const run = async (models: string[], does: Record<string, Attempt>, maxAttempts?: number) => {
    const from = events.length;
    const tried: string[] = [];
    const { runId } = runtime.run({
      message: "m",
      models,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      async runAttempt(input) {
        tried.push(input.model);
        does[input.model]?.(input);
        return { assistantText: "ok" };
      },
    });
    const result = (await runtime.wait(runId)) as { status?: string };
    const own = events.slice(from);
    return {
      runId,
      result,
      tried,
      events: own,
      failed: own.flatMap((e) => (e.stream === "run.failed" ? [e.data] : [])),
      failovers: own.flatMap((e) => (e.stream === "notice" && e.data.kind === "failover" ? [e.data] : [])),
    };
  };
  const logged = (event: string) => logger.snapshot().filter((line) => line.event === event);
  return { run, cooled, logger, logged };
}

describe("SpongeAgentRuntime — 답에서 잡힌 키 모양 (T-2267)", () => {
  it.each([
    ["ko", KO],
    ["en", EN],
  ] as const)("K4 후보가 남아도 첫 모델에서 끝나고 이유를 말한다 (%s)", async (locale, text) => {
    const h = setup(locale);
    const r = await h.run([SONNET, HAIKU, GEMINI], { [SONNET]: throwing(stopped) });
    expect(r.tried).toEqual([SONNET]);
    expect(r.result.status).toBe("error");
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.errorKind).toBe("credential_in_answer");
    expect(r.failed[0]?.message).toBe(text);
    expect(r.failovers).toEqual([]);
    expect(h.cooled).toEqual([]);
  });

  it("K5 후보가 하나면 시도가 남아도 한 번만 부른다", async () => {
    const h = setup();
    const r = await h.run([SONNET], { [SONNET]: throwing(stopped) }, 3);
    expect(r.tried).toEqual([SONNET]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ message: KO, errorKind: "credential_in_answer" });
    expect(h.cooled).toEqual([]);
  });

  it("K6 후보를 옮긴 뒤 멈춰도 runId 는 하나, 끝 이벤트도 하나다", async () => {
    const h = setup();
    const r = await h.run([SONNET, HAIKU, GEMINI], { [SONNET]: throwing(() => http(429)), [HAIKU]: throwing(stopped) });
    expect(r.tried).toEqual([SONNET, HAIKU]);
    expect(new Set(r.events.map((e) => e.runId))).toEqual(new Set([r.runId]));
    const ends = r.events.map((e) => e.stream).filter((s) => s === "run.failed" || s === "run.completed" || s === "run.aborted");
    expect(ends).toEqual(["run.failed"]);
    expect(r.events.at(-1)?.stream).toBe("run.failed");
    const attempts = r.events.flatMap((e) => (e.stream === "lifecycle" && e.data.phase !== "accepted" ? [[e.data.phase, e.data.attempt]] : []));
    expect(attempts).toEqual([["attempt.start", 1], ["attempt.error", 1], ["attempt.start", 2], ["attempt.error", 2]]);
    expect(r.failovers).toHaveLength(1);
    expect(r.failed[0]?.message).toBe(KO);
    expect(h.cooled).toEqual([{ id: SONNET, reason: "rate_limit" }]);
  });

  it("K7 다른 이유로 끝나면 전처럼 후보 요약이다", async () => {
    const r = await setup().run([SONNET, GEMINI], { [SONNET]: throwing(() => http(429)), [GEMINI]: throwing(() => http(503)) });
    expect(r.failed[0]?.message).toContain("2개 후보 전부 실패 — 마지막: ");
    expect(r.failed[0]?.errorKind).toBe("unavailable");
  });

  it("K8 실제 검사가 멈춘 run 의 이벤트·로그·결과에 키 값이 없다", async () => {
    const h = setup();
    const r = await h.run([SONNET, GEMINI], {
      [SONNET]: (input) => {
        const onChunk = buildOnChunkWrapper(new CredentialMonitor(h.logger), input.onChunk);
        onChunk?.("설정은 이렇습니다: ");
        onChunk?.(`key=${FAKE_KEY}`);
      },
    });
    expect(r.tried).toEqual([SONNET]);
    expect(r.failed[0]).toMatchObject({ message: KO, errorKind: "credential_in_answer" });
    const all = JSON.stringify([r.events, h.logger.snapshot(), r.result]);
    expect(all).toContain("설정은 이렇습니다: ");
    expect(all).toContain(PATTERN);
    expect(all).not.toContain(FAKE_KEY);
  });

  it("K8b 긴 글 블록의 1만 자 뒤에 있는 키도 멈추고 그 블록은 나가지 않는다 (T-2301)", async () => {
    const h = setup();
    const r = await h.run([SONNET, GEMINI], {
      [SONNET]: (input) => {
        buildOnChunkWrapper(new CredentialMonitor(h.logger), input.onChunk)?.(`${"가".repeat(11_799)} ${FAKE_KEY} `.padEnd(20_000, "나"));
      },
    });
    expect(r.tried).toEqual([SONNET]);
    expect(r.failed[0]).toMatchObject({ message: KO, errorKind: "credential_in_answer" });
    const all = JSON.stringify([r.events, h.logger.snapshot(), r.result]);
    expect(all).toContain(PATTERN);
    expect(all).not.toContain(FAKE_KEY);
  });

  it("K9 다음 메시지도 같은 모델을 먼저 부른다", async () => {
    const h = setup();
    await h.run([SONNET, HAIKU], { [SONNET]: throwing(stopped) });
    const next = await h.run([SONNET, HAIKU], {});
    expect(next.tried).toEqual([SONNET]);
    expect(next.result.status).toBe("complete");
  });

  it("K10 쿨다운을 걸지 않은 일과 시도의 실패가 로그에 한 줄씩 남는다", async () => {
    const h = setup();
    const r = await h.run([SONNET, HAIKU, GEMINI], { [SONNET]: throwing(stopped) });
    const skipped = h.logged("agent.run.cooldown_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ runId: r.runId, model: SONNET, reason: "credential_in_answer", cause: "credential_in_answer" });
    expect(h.logged("agent.run.attempt_error")).toHaveLength(1);
  });

  it("K11 toolsUsed 는 연결 실패 때와 같은 규칙이다", async () => {
    const afterTool = (error: () => Error): Attempt => (input) => {
      input.onToolCall?.("t1", "bash", { command: "true" });
      input.onToolResult?.("t1", "ok", false);
      throw error();
    };
    const key = await setup().run([SONNET], { [SONNET]: afterTool(stopped) });
    const net = await setup().run([SONNET], { [SONNET]: afterTool(() => new APIConnectionError({ message: undefined })) });
    expect(key.failed[0]?.toolsUsed).toBe(true);
    expect(key.failed[0]?.toolsUsed).toBe(net.failed[0]?.toolsUsed);
  });
});
