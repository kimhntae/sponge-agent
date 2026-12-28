import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { CATALOGS } from "../../../../src/contracts/copy/catalogs.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { UsageAggregator } from "../../../../src/platform/observability/usage.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1800 — 올바른 `init` 을 확인하기 전에 온 모델 출력은 콜백으로 나가지 않고, 프로세스를 멈추고 실패로 끝낸다.
// 일반 실행과 1회(`toolsDisabled`) 실행을 같은 케이스로 돌린다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR,
  claudeInitLine,
  MALFORMED_INIT_TOOLS,
  RESULT_FLAG_COMBINATIONS,
  stubMcp,
} from "../../../helpers/claudecode-mcp.js";
import { oneshotFolder } from "../../../helpers/work-folders.js";
const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};
type Script = (child: Child) => void;

/** `kill` is only recorded: the script can keep sending output, as a real process does before it dies. */
function makeChild(script: Script): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.pid = 4242;
  child.kill = vi.fn();
  setImmediate(() => script(child));
  return child;
}

const MARK = "SECRET_MARK_T1800";
const textLine = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: MARK }] } });
const toolUseLine = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: MARK } }] },
});
const toolResultLine = JSON.stringify({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: "t1", content: MARK }] },
});
/** Carries usage and a context window, so a line that slips through shows up in every sink. */
const resultWith = (fields: Record<string, unknown>) =>
  JSON.stringify({
    type: "result",
    result: "답",
    usage: { input_tokens: 10, output_tokens: 5 },
    modelUsage: { "claude-haiku-5-5": { contextWindow: 200_000 } },
    ...fields,
  });
const successLine = resultWith({ subtype: "success", is_error: false });
const errorLine = resultWith({ subtype: "error_during_execution", is_error: true, result: "boom" });

const sendRaw = (child: Child, raw: string) => child.stdout.emit("data", Buffer.from(raw, "utf8"));
/** One stdout chunk holding all of `lines`. */
const send = (child: Child, ...lines: readonly string[]) => sendRaw(child, lines.map((l) => `${l}\n`).join(""));

const sessionKey = normalizeStoreSessionKey("project:main:t1800");
type TestLocale = "ko" | "en";
const unverified = (locale: TestLocale = "ko") => CATALOGS[locale].claudecode.initUnverified;

async function runScript(
  toolsDisabled: boolean,
  script: Script,
  over: Partial<AttemptInput> = {},
  locale: TestLocale = "ko",
) {
  const child = makeChild(script);
  mockSpawn.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const logger = new InMemoryStructuredLogger();
  const usage = new UsageAggregator();
  const mcp = stubMcp();
  const onContextWindow = vi.fn();
  const onChunk = vi.fn();
  const onToolCall = vi.fn();
  const onToolResult = vi.fn();
  const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp, locale, logger, usageAggregator: usage, onContextWindow, oneshotWorkFolder: oneshotFolder("/data/state/cli-work/oneshot") });
  const outcome = await Promise.resolve(
    executor.execute({
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "claudecode",
      model: "cc-haiku",
      history: [],
      turn: "hello",
      sessionKey,
      abortSignal: new AbortController().signal, workingDir: "/tmp",
      ...(toolsDisabled ? { toolsDisabled: true } : {}),
      onChunk,
      onToolCall,
      onToolResult,
      ...over,
    }),
  ).then(
    (output) => ({ output, error: undefined }),
    (error: unknown) => ({ output: undefined, error: error as Error }),
  );
  const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
  return {
    ...outcome,
    child,
    logger,
    events,
    mcp,
    /** Every way something can leave the run, counted. */
    leaked: () => ({
      onChunk: onChunk.mock.calls.length,
      onToolCall: onToolCall.mock.calls.length,
      onToolResult: onToolResult.mock.calls.length,
      onContextWindow: onContextWindow.mock.calls.length,
      usage: usage.list().length,
      ttft: usage.listTtft().length,
      ttftLog: events("provider.ttft").length,
    }),
  };
}

const NOTHING = { onChunk: 0, onToolCall: 0, onToolResult: 0, onContextWindow: 0, usage: 0, ttft: 0, ttftLog: 0 };

const FIRST_OUTPUT: ReadonlyArray<readonly [label: string, line: string]> = [
  ["글", textLine],
  ["도구 호출", toolUseLine],
  ["도구 결과", toolResultLine],
  ["성공 result", successLine],
];

const MODES = [
  {
    name: "일반",
    toolsDisabled: false,
    isolation: "mcp",
    validInit: (over: Record<string, unknown> = {}) => claudeInitLine(over),
    rejectedInit: claudeInitLine({ tools: ["mcp__sponge__bash", "Bash"] }),
    rejectedText: CATALOGS.ko.claudecode.foreignToolsExposed,
  },
  {
    name: "1회",
    toolsDisabled: true,
    isolation: "none",
    validInit: (over: Record<string, unknown> = {}) => claudeInitLine({ tools: [], mcp_servers: [], ...over }),
    rejectedInit: claudeInitLine({ tools: ["Bash"], mcp_servers: [] }),
    rejectedText: CATALOGS.ko.claudecode.toolsExposedInToollessRun,
  },
];

describe.each(MODES)("ClaudeCodeAttemptExecutor — init 관문, $name 실행 (T-1800)", (mode) => {
  const run = (script: Script, over?: Partial<AttemptInput>, locale?: TestLocale) =>
    runScript(mode.toolsDisabled, script, over, locale);

  beforeEach(() => {
    mockSpawn.mockReset();
  });

  const INIT_ARRIVALS: ReadonlyArray<readonly [string, Script]> = [
    [
      "한 줄을 두 청크로 나눈 init",
      (c) => {
        const line = mode.validInit();
        sendRaw(c, line.slice(0, 20));
        sendRaw(c, `${line.slice(20)}\n`);
      },
    ],
    ["다른 system 줄 뒤의 init", (c) => send(c, JSON.stringify({ type: "system", subtype: "status" }), mode.validInit())],
  ];
  it.each(INIT_ARRIVALS)("IG-E1 올바른 init 은 지금처럼 통과한다 — %s", async (_label, sendInit) => {
    const r = await run((c) => {
      sendInit(c);
      send(c, textLine, successLine);
      c.emit("close", 0);
    });
    expect(r.error).toBeUndefined();
    expect(r.output?.assistantText).toBe(MARK);
    expect(r.leaked()).toEqual({
      onChunk: 1, onToolCall: 0, onToolResult: 0, onContextWindow: 1, usage: 1, ttft: 1, ttftLog: 1,
    });
    expect(r.child.kill).not.toHaveBeenCalled();
  });

  it.each(FIRST_OUTPUT)("IG-E2·O1 init 없이 먼저 온 출력은 멈추고 내보내지 않는다 — %s", async (_label, line) => {
    const r = await run((c) => {
      send(c, line, successLine);
      c.emit("close", 0);
    });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.message).toBe(unverified());
    expect(r.child.kill).toHaveBeenCalledTimes(1);
    expect(r.leaked()).toEqual(NOTHING);
    expect(r.events("claudecode.tool_isolation.unverified")).toEqual([
      expect.objectContaining({ level: "error", reason: "output-before-init", sessionKey, isolation: mode.isolation }),
    ]);
    expect(r.events("claudecode.tool_isolation.violated")).toHaveLength(0);
  });

  it.each(MALFORMED_INIT_TOOLS)("IG-E3·O1 tools 모양이 틀린 init 은 멈추고 내보내지 않는다 — %s", async (_label, tools) => {
    const r = await run((c) => {
      send(c, mode.validInit({ tools }), textLine, successLine);
      c.emit("close", 0);
    });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.message).toBe(unverified());
    expect(r.child.kill).toHaveBeenCalledTimes(1);
    expect(r.leaked()).toEqual(NOTHING);
    expect(r.events("claudecode.tool_isolation.unverified")).toEqual([
      expect.objectContaining({ level: "error", reason: "init-malformed", sessionKey, isolation: mode.isolation }),
    ]);
    expect(r.events("claudecode.tool_isolation.violated")).toHaveLength(0);
  });

  it("IG-E4 줄바꿈 없는 마지막 성공 result 도 init 이 없으면 통과하지 못한다", async () => {
    const r = await run((c) => {
      sendRaw(c, successLine);
      c.emit("close", 0);
    });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.message).toBe(unverified());
    expect(r.leaked()).toEqual(NOTHING);
  });

  const STOPS = [
    { cause: "output-before-init", stop: textLine, message: unverified() },
    { cause: "init-malformed", stop: mode.validInit({ tools: [{}] }), message: unverified() },
    { cause: "init-rejected", stop: mode.rejectedInit, message: mode.rejectedText },
  ];
  const LATER = [mode.validInit(), textLine, toolUseLine, toolResultLine, successLine];
  const ARRIVALS: ReadonlyArray<{ where: string; arrive: (c: Child, stop: string) => void }> = [
    { where: "같은 청크", arrive: (c, stop) => send(c, stop, ...LATER) },
    {
      where: "다음 청크",
      arrive: (c, stop) => {
        send(c, stop);
        send(c, ...LATER);
      },
    },
    {
      where: "종료 때 남은 버퍼",
      arrive: (c, stop) => {
        send(c, stop);
        sendRaw(c, LATER.join("\n"));
      },
    },
  ];
  it.each(STOPS.flatMap((s) => ARRIVALS.map((a) => ({ ...s, ...a }))))(
    "IG-E5 멈춘 뒤의 줄은 올바른 init 이 와도 나가지 않는다 — $cause · $where",
    async ({ stop, message, arrive }) => {
      const r = await run((c) => {
        arrive(c, stop);
        c.emit("close", 0);
      });
      expect(r.error).toBeInstanceOf(Error);
      expect(r.error?.message).toBe(message);
      expect(r.child.kill).toHaveBeenCalledTimes(1);
      expect(r.leaked()).toEqual(NOTHING);
    },
  );

  it("IG-E6 정상으로 끝난 실행의 늦은 줄은 지금처럼 처리한다 — 던진 예외는 경고로 남는다", async () => {
    const r = await run(
      (c) => {
        send(c, mode.validInit(), successLine);
        send(c, textLine);
        c.emit("close", 0);
      },
      {
        onChunk: () => {
          throw new Error("late boom");
        },
      },
    );
    expect(r.output?.assistantText).toBe("답");
    expect(r.events("claudecode.executor.late-callback-error")).toEqual([
      expect.objectContaining({ error: "late boom" }),
    ]);
  });

  const EARLY_FAILURES: ReadonlyArray<readonly [string, Script, string]> = [
    [
      "오류 result",
      (c) => {
        send(c, errorLine);
        c.emit("close", 1);
      },
      "claude 실행 실패: boom",
    ],
    ["종료 코드 1", (c) => c.emit("close", 1), "claude 프로세스가 예기치 않게 종료됐습니다 (code 1)"],
    ["stdin 오류", (c) => c.stdin.emit("error", new Error("write EPIPE")), "write EPIPE"],
    ["결과 없이 코드 0", (c) => c.emit("close", 0), CATALOGS.ko.claudecode.endedWithoutResult],
  ];
  it.each(EARLY_FAILURES)("IG-E7 init 전의 오류는 원래 문구 그대로다 — %s", async (_label, script, message) => {
    const r = await run(script);
    expect(r.error?.message).toBe(message);
    expect(r.events("claudecode.tool_isolation.unverified")).toHaveLength(0);
  });

  it("IG-E7 init 전의 abort 는 AbortError 그대로다", async () => {
    const ac = new AbortController();
    const r = await run(() => ac.abort(), { abortSignal: ac.signal });
    expect(r.error?.name).toBe("AbortError");
    expect(r.events("claudecode.tool_isolation.unverified")).toHaveLength(0);
  });

  it.each(RESULT_FLAG_COMBINATIONS)("IG-E8 init 없이 온 result 는 어떤 값이어도 성공하지 않는다 — %j", async (flags) => {
    const r = await run((c) => {
      send(c, resultWith(flags));
      c.emit("close", 0);
    });
    expect(r.output).toBeUndefined();
    expect(r.error).toBeInstanceOf(Error);
    expect(r.leaked()).toEqual(NOTHING);
  });

  it.each([
    ["틀린 init", mode.validInit({ tools: "x" })],
    ["먼저 온 출력", textLine],
  ])("IG-E9 실패 문구는 설정한 언어로 나온다 — %s", async (_label, line) => {
    const messages = new Set<string | undefined>();
    for (const locale of ["ko", "en"] as const) {
      const r = await run(
        (c) => {
          send(c, line);
          c.emit("close", 0);
        },
        {},
        locale,
      );
      expect(unverified(locale)).toBeTruthy();
      expect(unverified(locale)).not.toBe(CATALOGS[locale].claudecode.foreignToolsExposed);
      expect(r.error?.message).toBe(unverified(locale));
      messages.add(r.error?.message);
    }
    expect(messages.size).toBe(2);
  });

  it("IG-E11 init 전 오류 뒤에 올바른 init 이 늦게 오면 지금처럼 그 뒤의 줄을 처리한다", async () => {
    const r = await run((c) => {
      send(c, errorLine);
      send(c, mode.validInit());
      send(c, textLine, toolUseLine, toolResultLine);
      c.emit("close", 1);
    });
    expect(r.error?.message).toBe("claude 실행 실패: boom");
    expect(r.leaked()).toMatchObject({ onChunk: 1, onToolCall: 1, onToolResult: 1 });
    expect(r.child.kill).not.toHaveBeenCalled();
    expect(r.events("claudecode.tool_isolation.unverified")).toHaveLength(0);
  });

  it("IG-E12 init 전 오류 뒤에 init 없이 온 출력은 나가지 않고 첫 오류 문구가 남는다", async () => {
    const r = await run((c) => {
      send(c, errorLine);
      send(c, textLine, toolUseLine, toolResultLine);
      c.emit("close", 1);
    });
    expect(r.error?.message).toBe("claude 실행 실패: boom");
    expect(r.leaked()).toEqual(NOTHING);
  });

  it.each([
    ["먼저 온 출력", [textLine, toolUseLine, successLine]],
    ["틀린 init", [mode.validInit({ tools: [MARK, { name: MARK }] }), textLine, successLine]],
  ])("IG-O2 로그에 출력과 도구 이름을 남기지 않는다 — %s", async (_label, lines) => {
    const r = await run((c) => {
      send(c, ...lines);
      c.emit("close", 0);
    });
    expect(r.events("claudecode.tool_isolation.unverified")).toHaveLength(1);
    expect(JSON.stringify(r.logger.snapshot())).not.toContain(MARK);
  });

  it("IG-O3 격리 검사에 걸린 init 은 기존 문구와 로그 그대로다", async () => {
    const r = await run((c) => {
      send(c, mode.rejectedInit);
      c.emit("close", 0);
    });
    expect(r.error?.message).toBe(mode.rejectedText);
    expect(r.events("claudecode.tool_isolation.violated")).toEqual([
      expect.objectContaining({ level: "error", leaked: ["Bash"] }),
    ]);
    expect(r.events("claudecode.tool_isolation.unverified")).toHaveLength(0);
  });
});

describe("ClaudeCodeAttemptExecutor — init 관문과 MCP 토큰 (T-1800)", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  const STOPPED: Array<[label: string, lines: string[]]> = [
    ...FIRST_OUTPUT.map(([label, line]): [string, string[]] => [label, [line, successLine]]),
    ...MALFORMED_INIT_TOOLS.map(([label, tools]): [string, string[]] => [
      `틀린 init (${label})`,
      [claudeInitLine({ tools }), toolUseLine, successLine],
    ]),
  ];
  it.each(STOPPED)("IG-E10 멈춘 일반 실행은 토큰을 폐기하고 tools-unfinished 를 남기지 않는다 — %s", async (_label, lines) => {
    const r = await runScript(false, (c) => {
      send(c, ...lines);
      c.emit("close", 0);
    });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.error?.message).toBe(unverified());
    expect(r.mcp.revoked).toEqual(["tok-1"]);
    expect(r.events("claudecode.executor.tools-unfinished")).toHaveLength(0);
  });
});
