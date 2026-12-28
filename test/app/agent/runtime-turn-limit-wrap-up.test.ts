import { describe, expect, it } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { runToolLoop } from "../../../src/adapters/providers/_common/run-loop.js";
import type { AttemptExecutor, AttemptInput } from "../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../helpers/listed-tools.js";
import { turnOf } from "../../helpers/tool-loop-turn.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";

// T-1978 — 턴 상한의 마무리 글이 기록·완료 이벤트에 들어가고 다음 턴의 기록으로 모델에게 다시 간다.

const SEEN = "SIZE W16.2 x D40.6 x H18.4";

describe("runtime — 턴 상한의 마무리 글 (T-1978)", () => {
  it("RT1 앞 글+마무리 글이 turn-limit 과 함께 기록되고, 안내는 하나, 다음 run 의 기록에 실린다", async () => {
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
    const events: RuntimeEvent[] = [];
    runtime.onEvent((event) => events.push(event));
    const atLimit: AttemptExecutor = (input) =>
      runToolLoop({
        input,
        deps: { model: "m1", toolPolicy: allowAllPolicy(), toolRegistry: { listTools: listKnownTools, executeTool: async () => "ok" } },
        model: "m1",
        providerName: "fake",
        callModel: async (turn, wrapUp) =>
          turnOf(
            wrapUp !== undefined
              ? { text: SEEN, toolCalls: [] }
              : { text: turn === 0 ? "Looking. " : "", toolCalls: [{ id: `c${String(turn)}`, name: "bash", input: {} }] },
          ),
        submitToolResults: () => undefined,
        replaceTurn: () => undefined,
        withdrawToolResults: () => undefined,
      });
    const sessionKey = "project:main:wrap-up";
    const first = runtime.run({ sessionKey, message: "find the sizes", models: ["m1"], runAttempt: atLimit });
    const finished = (await runtime.wait(first.runId)) as Record<string, unknown>;
    expect(finished["status"]).toBe("complete");

    const line = runtime.runStore.getSessionTranscript(first.sessionId).find((entry) => entry.role === "assistant");
    expect(line).toMatchObject({ text: `Looking. \n\n${SEEN}`, cutOff: "turn-limit" });
    const notices = events.filter((e) => e.stream === "notice" && (e.data as Record<string, unknown>)["kind"] === "answer-cut-off");
    expect(notices.map((e) => (e.data as Record<string, unknown>)["message"])).toEqual([CATALOGS.ko.runtime.answerCutOffTurnLimit]);

    let next: AttemptInput | undefined;
    const second = runtime.run({
      sessionKey,
      message: "계속",
      models: ["m1"],
      runAttempt: async (input) => {
        next = input;
        return { assistantText: "ok" };
      },
    });
    await runtime.wait(second.runId);
    expect(next!.history.filter((h) => h.role === "assistant").some((h) => h.content.includes(SEEN))).toBe(true);
  });
});
