// T-1998 — 성공한 실행이 돌려주는 글은 모든 턴의 글이고, 화면으로 나간 조각의 합과 같다. CLI 의 `result` 는 마지막 글뿐이라
// 마지막 턴이 화면에 아무 글도 내지 않았을 때만 쓴다. 케이스 ID 는 run 의 design.md §5 를 따른다.
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import {
  CLI_REFUSED_TEXT,
  assistantTextLine as say,
  connectionFailedLine,
  successResultLine as done,
  syntheticErrorLine,
  toolResultLine,
  toolUseLine,
} from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { LAST_TEXT_CASES } from "../../../helpers/last-text-cases.js";
import { fakeClaudeChild } from "../../../helpers/fake-claude-child.js";

const tool = (id = "t1") => [toolUseLine(id), toolResultLine(id, "ok")];
const BROKEN = '{"type":"assistant","message":{"content":[{"type":"text","text":"끊긴';
const delta = (text: string) =>
  JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });

function setupRaw(turns: string[][], over: { warmIdleMs?: number; logger?: InMemoryStructuredLogger; input?: Partial<AttemptInput> } = {}) {
  vi.mocked(spawn).mockReturnValueOnce(
    fakeClaudeChild(turns.map((lines) => [claudeInitLine(), ...lines]), 0) as ReturnType<typeof spawn>,
  );
  const executor = new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: stubMcp(),
    locale: "ko",
    ...(over.logger ? { logger: over.logger } : {}),
    ...(over.warmIdleMs !== undefined ? { warmIdleMs: over.warmIdleMs } : {}),
  });
  return async (more: Partial<AttemptInput> = {}) => {
    const chunks: string[] = [];
    const output = await executor.execute({
      runId: "r1", sessionId: "s1", attempt: 1, provider: "claudecode", model: "cc-sonnet", history: [], turn: "hi",
      sessionKey: normalizeStoreSessionKey("project:main:cron:abc"), abortSignal: new AbortController().signal, workingDir: "/tmp",
      onChunk: (text) => void chunks.push(text),
      ...over.input, ...more,
    });
    return { output, screen: chunks.join("") };
  };
}
function setup(...args: Parameters<typeof setupRaw>) {
  const execute = setupRaw(...args);
  return async (more: Partial<AttemptInput> = {}) => {
    const { output, screen } = await execute(more);
    return { text: output.assistantText, cutOff: output.cutOff, screen };
  };
}
const run = (...lines: string[]) => setup([lines])();

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("claudecode — 모든 턴의 글을 돌려준다 (T-1998)", () => {
  it.each([
    ["A1·C2·E1 도구 앞의 글과 마지막 글", [say("A"), ...tool(), say("B"), done("B")], "A\n\nB"],
    ["A1 세 턴, 글 없는 턴이 끼어도 구분은 한 번", [say("A"), ...tool(), ...tool("t2"), say("B"), ...tool("t3"), say("C"), done("C")], "A\n\nB\n\nC"],
    ["A3 글 하나", [say("A"), done("A")], "A"],
    ["A3 한 턴의 여러 글은 붙은 채다", [say("문장 중"), say("간"), done("간")], "문장 중간"],
    ["A3 한 턴의 화면 글이 곧 답이다", [say("쓰는 중"), done("답")], "쓰는 중"],
    ["C1 마지막 글 줄이 깨지면 result 의 글을 화면과 기록에 함께 싣는다", [say("A"), ...tool(), BROKEN, done("B")], "A\n\nB"],
    ["C1 마지막 글이 앞 글의 꼬리와 같은 글자여도 잃지 않는다", [say("값은 15"), ...tool(), done("5")], "값은 15\n\n5"],
    ["C2 모델이 턴마다 같은 글을 쓰면 쓴 만큼 남는다", [say("A"), ...tool(), say("A"), done("A")], "A\n\nA"],
    ["C2 마지막 턴에 글이 없고 result 가 앞 턴의 글이면 다시 싣지 않는다", [say("A"), ...tool(), done("A")], "A"],
    ["C2 스트림 조각과 완성된 줄이 같은 글이면 한 번만 싣는다", [delta("A"), say("A"), ...tool(), delta("B"), say("B"), done("B")], "A\n\nB"],
  ])("%s", async (_name, lines, whole) => {
    expect(await run(...lines)).toEqual({ text: whole, screen: whole, cutOff: undefined });
  });

  it("A2 조각을 받을 곳이 없어도 같은 글을 돌려준다", async () => {
    const execute = setup([[say("A"), ...tool(), say("B"), done("B")]]);
    expect((await execute({ onChunk: undefined })).text).toBe("A\n\nB");
  });

  it.each([
    ["앞", [syntheticErrorLine(), say("A"), ...tool(), say("B")]],
    ["턴 사이", [say("A"), ...tool(), syntheticErrorLine(), say("B")]],
    ["뒤", [say("A"), ...tool(), say("B"), syntheticErrorLine()]],
  ])("D1 CLI 가 쓴 오류 글은 %s에 있어도 싣지 않는다", async (_where, lines) => {
    const seen = await run(...lines, done("B"));
    expect(seen).toEqual({ text: "A\n\nB", screen: "A\n\nB", cutOff: undefined });
    expect(seen.text).not.toContain(CLI_REFUSED_TEXT);
  });

  it.each([
    ["B1 result 에만 글이 있음", [done("B")]],
    ["B1 글 줄이 모두 깨짐", [BROKEN, BROKEN, done("B")]],
    ["B2 도구만 돌림", [...tool(), done("B")]],
  ])("%s — 조각 없이 돌려주기만 한다", async (_name, lines) => {
    expect(await run(...lines)).toEqual({ text: "B", screen: "", cutOff: undefined });
  });

  it("B3 글 조각이 없는 실행은 던지는 콜백에도 성공하고 첫 토큰 시간을 남기지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const execute = setup([[...tool(), done("B")]], { logger });
    expect((await execute({ onChunk: () => { throw new Error("boom"); } })).text).toBe("B");
    expect(logger.snapshot().filter((e) => e.event === "provider.ttft")).toEqual([]);
  });

  it("F1 줄바꿈 없이 끝난 마지막 result 줄의 글도 잃지 않는다", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, kill: vi.fn(),
      stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() }),
    });
    const execute = setup([]);
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementationOnce(() => {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from([claudeInitLine(), say("A"), ...tool(), done("B")].join("\n")));
        child.emit("close", 0);
      });
      return child as unknown as ReturnType<typeof spawn>;
    });
    expect(await execute()).toEqual({ text: "A\n\nB", screen: "A\n\nB", cutOff: undefined });
  });

  it("G1 살려 둔 프로세스의 다음 턴에 앞 턴의 글이 섞이지 않는다", async () => {
    const execute = setup([[say("A"), ...tool(), say("B"), done("B")], [say("C"), ...tool(), say("D"), done("D")]], {
      warmIdleMs: 60_000,
      input: { sessionKey: normalizeStoreSessionKey("project:main:main") },
    });
    expect((await execute()).text).toBe("A\n\nB");
    const history = [{ role: "user" as const, content: "hi" }, { role: "assistant" as const, content: "A\n\nB" }];
    const prompts: string[] = [];
    const second = await execute({
      history, turn: "계속",
      onPromptSent: (sent) => { if (sent.kind === "prompt") prompts.push(sent.prompt); },
    });
    // 이어 가는 세션에는 이번 턴만 간다 — 기록이 길어져도 다음 턴의 프롬프트는 그대로다.
    expect(prompts).toEqual(["계속"]);
    expect(second).toMatchObject({ text: "C\n\nD", screen: "C\n\nD" });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it("H1 실패한 실행은 앞 글이 있어도 글을 돌려주지 않는다", async () => {
    await expect(run(say("A"), ...tool(), syntheticErrorLine(), connectionFailedLine())).rejects.toBeInstanceOf(Error);
  });

  it("H2 중단된 실행도 글을 돌려주지 않는다", async () => {
    const controller = new AbortController();
    const execute = setup([[say("A"), ...tool(), say("B"), done("B")]]);
    await expect(
      execute({ abortSignal: controller.signal, onToolResult: () => { controller.abort(); return undefined; } }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("F2 도구만 돌리고 말없이 끝나면 앞 글을 돌려주고 빈 답으로 알린다", async () => {
    expect(await run(say("A"), ...tool(), done(""))).toEqual({ text: "A", screen: "A", cutOff: "empty" });
  });

  it("F2 글이 전혀 없으면 빈 답이다", async () => {
    expect(await run(...tool(), done(""))).toEqual({ text: "", screen: "", cutOff: "empty" });
  });
});

describe("claudecode — 도구 없는 한 번짜리 호출 (T-1998)", () => {
  it.each([
    ["I1", "NOTHING", true],
    ["I1", '{"name":"sponge"}', true],
    ["I2", "NOTHING", false],
  ])("%s 표시·JSON 답 %s 은 그대로다 (글 줄 %s)", async (_id, answer, spoken) => {
    vi.mocked(spawn).mockReturnValueOnce(
      fakeClaudeChild([[claudeInitLine({ tools: [] }), ...(spoken ? [say(answer)] : []), done(answer)]], 0) as ReturnType<typeof spawn>,
    );
    const output = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute({
      runId: "r1", sessionId: "s1", attempt: 1, provider: "claudecode", model: "cc-sonnet", history: [], turn: "hi",
      sessionKey: normalizeStoreSessionKey("project:main:distill"), abortSignal: new AbortController().signal,
      toolsDisabled: true, workingDir: "/tmp",
    });
    expect(output.assistantText).toBe(answer);
  });
});

describe("claudecode — 마지막 글이 시작하는 자리 (T-2002)", () => {
  const start = async (...lines: string[]) => (await setupRaw([lines])()).output;

  it.each(LAST_TEXT_CASES)("E1 턴 $turns", async ({ turns, assistantText, lastTextStart }) => {
    const lines = turns.flatMap((text, i) => [...(text === "" ? [] : [say(text)]), ...(i < turns.length - 1 ? tool(`t${String(i)}`) : [])]);
    const output = await start(...lines, done(turns.at(-1)!));
    expect({ assistantText: output.assistantText, lastTextStart: output.lastTextStart }).toEqual({ assistantText, lastTextStart });
    expect("lastTextStart" in output).toBe(lastTextStart !== undefined);
  });

  it.each<[string, string[], string | undefined, number | undefined]>([
    ["X1 스트림 조각과 완성 줄이 겹침", [delta("A"), say("A"), ...tool(), delta("B"), say("B"), done("B")], "A\n\nB", 3],
    ["X2 글 없는 턴이 낌", [say("A"), ...tool(), ...tool("t2"), say("B"), ...tool("t3"), say("C"), done("C")], "A\n\nB\n\nC", 6],
    ["X3 한 턴의 여러 글 줄", [say("문장 중"), say("간"), done("간")], "문장 중간", undefined],
    ["X4 result 가 깨진 마지막 줄을 대신함", [say("A"), ...tool(), BROKEN, done("B")], "A\n\nB", 3],
    ["X4 앞 글의 꼬리와 같은 글자", [say("값은 15"), ...tool(), done("5")], "값은 15\n\n5", 7],
    ["X5 result 에만 글이 있음", [...tool(), done("B")], "B", undefined],
    ["X6 result 가 앞 글을 되풀이함", [say("A"), ...tool(), done("A")], "A", undefined],
    ["X6 글 하나 뒤의 빈 끝", [say("A"), ...tool(), done("")], "A", undefined],
    ["X7 두 글 뒤의 빈 끝", [say("A"), ...tool(), say("B"), ...tool("t2"), done("")], "A\n\nB", 3],
    ["X7 뒤에 CLI 오류 글", [say("A"), ...tool(), say("B"), syntheticErrorLine(), done("B")], "A\n\nB", 3],
  ])("%s", async (_name, lines, text, at) => {
    const output = await start(...lines);
    expect({ text: output.assistantText, at: output.lastTextStart }).toEqual({ text, at });
  });

  it("X8 조각을 받을 곳이 없어도 같고, 살려 둔 프로세스의 다음 실행에 앞 자리가 남지 않는다", async () => {
    const execute = setupRaw([[say("AAAA"), ...tool(), say("B"), done("B")], [say("C"), ...tool(), say("D"), done("D")]], {
      warmIdleMs: 60_000,
      input: { sessionKey: normalizeStoreSessionKey("project:main:main"), onChunk: undefined },
    });
    expect((await execute()).output.lastTextStart).toBe(6);
    const history = [{ role: "user" as const, content: "hi" }, { role: "assistant" as const, content: "AAAA\n\nB" }];
    expect((await execute({ history, turn: "계속" })).output.lastTextStart).toBe(3);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });
});
