// T-1531 — lines from outside a run (`chat.inject`, the `send` mirror) are written after the work already in the
// conversation's lane, like `appendAfterSessionWork` (T-229).
// Pass bar: run 20261126_t1531-mirror-lane design §5 ML1–ML8.
import { describe, expect, expectTypeOf, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { AgentServiceLike, RuntimeLike } from "../../../src/contracts/runtime.js";
import type { TranscriptEntry } from "../../../src/app/agent/run-store.js";
import type { TranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const KEY = normalizeStoreSessionKey("project:crawl:tg:7:topic:377");

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A writer that records each jsonl line it is handed, optionally failing the first one. */
function recordingWriter(options: { failFirst?: boolean } = {}): { writer: TranscriptWriter; lines: TranscriptEntry[] } {
  const lines: TranscriptEntry[] = [];
  let fail = options.failFirst === true;
  const writer = {
    append: (_key: string, _id: string, entry: TranscriptEntry) => {
      if (fail) {
        fail = false;
        throw new Error("disk full");
      }
      lines.push(entry);
    },
    appendDebugPrompt: () => undefined,
    resolvePath: () => "/dev/null",
    load: () => ({ entries: [], newerLines: 0 }),
  } as unknown as TranscriptWriter;
  return { writer, lines };
}

function makeRuntime(writer?: TranscriptWriter): SpongeAgentRuntime {
  return new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    ...(writer ? { transcriptWriter: writer } : {}),
  });
}

const label = (e: TranscriptEntry): string => (e.role === "tool" ? "tool" : `${e.role}:${e.text}`);

describe("미러 쓰기는 대화 레인 뒤에 (T-1531)", () => {
  it.each([
    ["ML1", "assistant"],
    ["ML2", "user"],
  ] as const)("%s run 진행 중 %s 미러는 그 run 의 마지막 줄 뒤에 쓰인다 — 메모리와 jsonl 같은 순서", async (_id, role) => {
    const { writer, lines } = recordingWriter();
    const runtime = makeRuntime(writer);
    const gate = deferred();
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["m"],
      async runAttempt({ onToolCall, onToolResult }) {
        await gate.promise;
        onToolCall?.("t1", "read_file", { path: "a" });
        onToolResult?.("t1", "x", false);
        return { assistantText: "답" };
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const mirrored = role === "assistant" ? runtime.appendAssistantMessage(KEY, "미러") : runtime.appendUserMessage(KEY, "미러");
    gate.resolve();
    await runtime.wait(runId);
    await mirrored;

    const expected = ["user:질문", "tool", "assistant:답", `${role}:미러`];
    expect(runtime.getSessionTranscript(KEY).map(label)).toEqual(expected);
    expect(lines.map(label)).toEqual(expected);
  });

  it("ML3 진행 run A·대기 run B 가 있으면 A → B → 미러 순서", async () => {
    const runtime = makeRuntime();
    const gate = deferred();
    const first = runtime.run({
      sessionKey: KEY,
      message: "첫째",
      models: ["m"],
      async runAttempt() {
        await gate.promise;
        return { assistantText: "첫 답" };
      },
    });
    const second = runtime.run({
      sessionKey: KEY,
      message: "둘째",
      models: ["m"],
      async runAttempt() {
        return { assistantText: "둘 답" };
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const mirrored = runtime.appendAssistantMessage(KEY, "미러");
    gate.resolve();
    await runtime.wait(first.runId);
    await runtime.wait(second.runId);
    await mirrored;
    expect(runtime.getSessionTranscript(KEY).map(label)).toEqual([
      "user:첫째",
      "assistant:첫 답",
      "user:둘째",
      "assistant:둘 답",
      "assistant:미러",
    ]);
  });

  it("ML4 레인이 비었으면 줄 하나 — role·text·runId·model 은 이전과 같고 이벤트는 없다", async () => {
    const runtime = makeRuntime();
    const events: string[] = [];
    runtime.onEvent((e) => events.push(e.stream));
    await runtime.appendAssistantMessage(KEY, "보냄", { provider: "sponge", model: "gateway-send", idempotencyKey: "idem-1" });
    await runtime.appendUserMessage(KEY, "주입");
    const [assistant, user, ...rest] = runtime.getSessionTranscript(KEY);
    expect(rest).toHaveLength(0);
    expect(assistant).toMatchObject({ role: "assistant", text: "보냄", runId: "idem-1", model: "gateway-send" });
    expect(user).toMatchObject({ role: "user", text: "주입" });
    expect(user!.runId.startsWith("gateway-inject-")).toBe(true);
    expect(events).toEqual([]);
  });

  it("ML5 대화 id 는 호출 순간의 것 — 레인이 비기 전에 자리가 새 대화로 바뀌어도 새 대화에는 쓰이지 않는다", async () => {
    const sessionStore = new InMemorySessionStore();
    const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger: new InMemoryStructuredLogger() });
    const gate = deferred();
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["m"],
      async runAttempt() {
        await gate.promise;
        return { assistantText: "답" };
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const before = sessionStore.getSession(KEY)!.sessionId;
    const mirrored = runtime.appendAssistantMessage(KEY, "미러");
    await sessionStore.resetSession(KEY);
    const after = sessionStore.getSession(KEY)?.sessionId;
    expect(after).not.toBe(before);
    gate.resolve();
    await runtime.wait(runId);
    await mirrored;
    expect(runtime.getSessionTranscript(KEY).map(label)).not.toContain("assistant:미러");
    expect(runtime.runStore.getSessionTranscript(before).map(label)).toEqual(["user:질문", "assistant:답", "assistant:미러"]);
  });

  it.each([
    ["ML6", "assistant"],
    ["ML7", "user"],
  ] as const)("%s %s 미러 쓰기가 실패하면 동기 throw 없이 reject, 그 뒤 run 은 정상 완료", async (_id, role) => {
    const { writer } = recordingWriter({ failFirst: true });
    const runtime = makeRuntime(writer);
    let mirrored: Promise<void> | undefined;
    expect(() => {
      mirrored = role === "assistant" ? runtime.appendAssistantMessage(KEY, "미러") : runtime.appendUserMessage(KEY, "미러");
    }).not.toThrow();
    await expect(mirrored).rejects.toThrow("disk full");
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["m"],
      async runAttempt() {
        return { assistantText: "됨" };
      },
    });
    const done = (await runtime.wait(runId)) as Record<string, unknown>;
    expect(done["status"]).toBe("complete");
  });

  it("ML8 두 계약의 두 메서드 반환형은 Promise<void>", () => {
    expectTypeOf<ReturnType<RuntimeLike["appendAssistantMessage"]>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<RuntimeLike["appendUserMessage"]>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<AgentServiceLike["appendAssistantMessage"]>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<AgentServiceLike["appendUserMessage"]>>().toEqualTypeOf<Promise<void>>();
  });
});
