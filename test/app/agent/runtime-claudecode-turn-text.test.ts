// T-1998 — claudecode 실행의 조각·답 이벤트·기록·완료 결과·`after_run`·예약 결과가 모두 같은 글(모든 턴의 글)이다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../src/adapters/providers/claudecode/executor.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { CronRunDelivery } from "../../../src/app/cron/run-delivery.js";
import type { RunEndHookContext } from "../../../src/contracts/hooks/hook-types.js";
import type { AssistantPayload } from "../../../src/contracts/runtime-events.js";
import { HookRegistry } from "../../../src/app/hooks/hook-registry.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";
import { lastTextOf } from "../../../src/core/text/last-turn-excerpt.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import {
  CLI_REFUSED_TEXT,
  assistantTextLine,
  connectionFailedLine,
  failedResultLine,
  successResultLine,
  syntheticErrorLine,
  toolResultLine,
  toolUseLine,
} from "../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../helpers/fake-claude-child.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const SESSION_KEY = "project:daily:cron:abc";
const tool = [toolUseLine("t1"), toolResultLine("t1", "ok")];
const twoTurns = (first: string, last: string) => [assistantTextLine(first), ...tool, assistantTextLine(last), successResultLine(last)];

/** Runs once; each attempt's CLI process writes the next entry of `attempts`. */
async function run(attempts: string[][] | AttemptExecutor, models = ["cc-sonnet"]) {
  for (const lines of typeof attempts === "function" ? [] : attempts) {
    vi.mocked(spawn).mockReturnValueOnce(fakeClaudeChild([[claudeInitLine(), ...lines]], 0) as ReturnType<typeof spawn>);
  }
  const logger = new InMemoryStructuredLogger();
  const afterRun: unknown[] = [];
  const hooked: RunEndHookContext[] = [];
  const events: AssistantPayload[] = [];
  const firstLines: unknown[] = [];
  const hookRegistry = new HookRegistry([
    { name: "seen", handler: async (ctx) => void (ctx.point === "after_run" && afterRun.push(ctx.payload.responseSummary)) },
    { name: "whole", handler: async (ctx) => void (ctx.point === "after_run" && hooked.push(ctx.payload)) },
  ]);
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger, hookRegistry });
  const deliver = vi.fn(async (_target: unknown, _text: string): Promise<DeliveryOutcome> => ({ status: "held" }));
  const delivery = new CronRunDelivery({
    locale: "ko",
    subscribe: (listener) => runtime.onEvent(listener),
    port: { deliver },
    logger,
    onRunSettled: (_key, _outcome, firstLine) => void firstLines.push(firstLine),
    getJob: () => ({ id: "cron:abc", name: "브리핑", origin: { channelType: "telegram", sessionKey: "project:daily:tg:7" } }),
  });
  const stop = delivery.start();
  const chunks: string[] = [];
  const answers: string[] = [];
  runtime.onEvent((event) => {
    if (event.stream === "chunk") chunks.push(event.data.delta);
    if (event.stream === "assistant") {
      answers.push(event.data.text);
      events.push(event.data);
    }
  });
  const { runId } = runtime.run({
    sessionKey: SESSION_KEY,
    message: "m",
    models,
    runAttempt: typeof attempts === "function" ? attempts : inFolder(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger })),
  });
  const ended = await runtime.wait(runId);
  await vi.waitFor(() => expect(firstLines).toHaveLength(1));
  expect(deliver).toHaveBeenCalledTimes(1);
  stop();
  const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey(SESSION_KEY));
  const recorded = transcript
    .flatMap((entry) => (entry.role === "assistant" ? [entry.text] : []));
  return { chunks, answers, recorded, afterRun, ended, events, hooked, transcript, firstLine: firstLines[0], delivered: deliver.mock.calls[0]?.[1] };
}

/** The session assembly names the folder in the product; these runs call the executor without it (T-2314). */
const inFolder = (executor: ClaudeCodeAttemptExecutor): AttemptExecutor => (input) =>
  executor.execute({ ...input, workingDir: "/tmp" });

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("runtime — claudecode 의 모든 턴의 글 (T-1998)", () => {
  it("E2 화면·답 이벤트·기록·완료 결과·after_run·예약 결과의 글이 같다", async () => {
    const whole = "내려보겠습니다.\n\n## 21쪽";
    const r = await run([twoTurns("내려보겠습니다.", "## 21쪽")]);
    expect(r.chunks.join("")).toBe(whole);
    expect(r.answers).toEqual([whole]);
    expect(r.recorded).toEqual([whole]);
    expect(r.ended).toMatchObject({ result: { text: whole } });
    expect(r.afterRun).toEqual([whole]);
    expect(r.delivered).toBe(`⏰ [daily] 브리핑\n\n${whole}`);
  });

  it("H1 다른 모델로 넘어가면 넘어간 답만 남고 앞 시도의 글과 CLI 오류 글은 없다", async () => {
    const r = await run(
      [
        [assistantTextLine("버린 글"), ...tool, syntheticErrorLine("API Error: 529 overloaded"), failedResultLine({ api_error_status: 529, result: "API Error: 529 overloaded" })],
        twoTurns("A", "B"),
      ],
      ["cc-sonnet", "cc-haiku"],
    );
    expect(r.answers).toEqual(["A\n\nB"]);
    expect(r.recorded).toEqual(["A\n\nB"]);
    expect(r.delivered).toBe("⏰ [daily] 브리핑\n\nA\n\nB");
    expect(r.chunks).toEqual(["버린 글", "A", "\n\nB"]);
  });

  it("H1 실패로 끝난 실행은 앞 글이 있어도 답을 남기지 않는다", async () => {
    const r = await run([[assistantTextLine("앞 글"), ...tool, syntheticErrorLine(), connectionFailedLine()]]);
    expect(r.answers).toEqual([]);
    expect(r.recorded).toEqual([]);
    expect(r.delivered).not.toContain("앞 글");
    expect(r.delivered).not.toContain(CLI_REFUSED_TEXT);
  });

  it("J1·T1·T5 첫 줄과 after_run 의 자리는 마지막 글을 가리키고, 기록에는 자리가 남지 않는다 (T-2002)", async () => {
    const r = await run([twoTurns("내려보겠습니다.", "## 21쪽")]);
    expect(r.firstLine).toBe("## 21쪽");
    expect(lastTextOf(r.events[0]!.text, r.events[0]!.lastTextStart)).toBe("## 21쪽");
    expect(lastTextOf(r.hooked[0]!.responseSummary!, r.hooked[0]!.lastTextStart)).toBe("## 21쪽");
    expect(r.recorded).toEqual(["내려보겠습니다.\n\n## 21쪽"]);
    expect(JSON.stringify(r.transcript)).not.toContain("lastTextStart");
  });
});

describe("runtime — 마지막 글의 자리를 이벤트와 after_run 에 넘긴다 (T-2002)", () => {
  it.each<[string, Awaited<ReturnType<AttemptExecutor>>, number | undefined, string]>([
    ["T2 자리가 있으면 그대로", { assistantText: "A\n\nB", lastTextStart: 3 }, 3, "B"],
    ["T2 없으면 둘 다 칸이 없다", { assistantText: "A" }, undefined, "A"],
    ["T3 앞에 공백이 있는 답", { assistantText: " \nA\n\nB", lastTextStart: 5 }, 5, "B"],
    ["T3 상한에서 끝난 답", { assistantText: "A\n\n본 값", lastTextStart: 3, cutOff: "turn-limit" }, 3, "본 값"],
  ])("%s", async (_name, output, start, last) => {
    const r = await run(async () => output);
    for (const seen of [r.events[0]!, r.hooked[0]!]) {
      expect(seen.lastTextStart).toBe(start);
      expect("lastTextStart" in seen).toBe(start !== undefined);
    }
    expect(r.answers).toEqual([output.assistantText]);
    expect(r.firstLine).toBe(last);
  });

  it("T4 앞 모델이 쓰다 만 글의 자리는 다음 모델의 답에 남지 않는다", async () => {
    const r = await run(
      [
        [assistantTextLine("버린 글"), ...tool, assistantTextLine("또 버린 글"), failedResultLine({ api_error_status: 529, result: "API Error: 529 overloaded" })],
        [assistantTextLine("A"), successResultLine("A")],
      ],
      ["cc-sonnet", "cc-haiku"],
    );
    expect(r.events).toHaveLength(1);
    expect("lastTextStart" in r.events[0]!).toBe(false);
    expect("lastTextStart" in r.hooked[0]!).toBe(false);
  });

  it("D4 글을 쓰다 실패한 실행의 after_run 은 이유만 말하고 자리가 없다", async () => {
    const r = await run([[assistantTextLine("앞 글"), ...tool, syntheticErrorLine(), connectionFailedLine()]]);
    expect(r.hooked[0]!.responseSummary).toMatch(/^\[error: /);
    expect("lastTextStart" in r.hooked[0]!).toBe(false);
  });
});
