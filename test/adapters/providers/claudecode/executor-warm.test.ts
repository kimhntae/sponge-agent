import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

// T-1918 — 대화 자리의 claudecode run 은 `claude` 프로세스를 다음 턴까지 살려 두고, 다음 턴을 그 프로세스의 표준 입력에
// stream-json 사용자 줄로 넣는다. 가짜 CLI 는 표준 입력에 한 번 쓰일 때마다 그 턴의 줄을 낸다(살려 둔 프로세스와 같다).

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";

const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
  emitLines: (lines: string[]) => void;
  close: (code: number | null) => void;
};

/** One turn's stdout: lines, then nothing (`hang`), or lines then the process closes with a code. */
type TurnScript = { lines: string[]; closeAfter?: number };

const SPONGE_TOOLS = ["mcp__sponge__read_file", "mcp__sponge__browser_screenshot"];
const init = (tools = SPONGE_TOOLS) =>
  JSON.stringify({ type: "system", subtype: "init", tools, mcp_servers: [{ name: "sponge", status: "connected" }] });
const text = (t: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const result = (t = "done", usage: Record<string, number> = { input_tokens: 2, output_tokens: 3 }) =>
  JSON.stringify({ type: "result", subtype: "success", result: t, is_error: false, usage });
const failed = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" });
const toolUse = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "tu-1", name: "mcp__sponge__browser_screenshot", input: {} }] },
});
const pictureResult = JSON.stringify({
  type: "user",
  message: {
    content: [
      {
        type: "tool_result",
        tool_use_id: "tu-1",
        content: [
          { type: "text", text: "shot" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } },
        ],
      },
    ],
  },
});

const ok = (answer = "done"): TurnScript => ({ lines: [init(), text(answer), result(answer)] });

let turns: TurnScript[] = [];
let spawned: Array<{ args: string[]; child: Child; cwd: string | undefined }> = [];
let projects: string;
let folder: string;

const argAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

function makeChild(): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 7;
  let closed = false;
  child.close = (code) => {
    if (closed) return;
    closed = true;
    child.emit("close", code);
  };
  child.emitLines = (lines) => {
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
  };
  child.stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(() => {
      const turn = turns.shift() ?? ok();
      setImmediate(() => {
        if (closed) return;
        child.emitLines(turn.lines);
        if (turn.closeAfter !== undefined) child.close(turn.closeAfter);
      });
      return true;
    }),
    // A CLI whose input ended exits once it has answered.
    end: vi.fn(() => {
      setImmediate(() => setImmediate(() => child.close(0)));
    }),
  });
  child.kill = vi.fn(() => {
    setImmediate(() => child.close(null));
    return true;
  });
  return child;
}

beforeEach(() => {
  projects = fs.mkdtempSync(path.join(os.tmpdir(), "t1918-projects-"));
  folder = path.join(projects, "-proj");
  fs.mkdirSync(folder);
  turns = [];
  spawned = [];
  mockSpawn.mockReset();
  mockSpawn.mockImplementation(((_cmd: string, args: string[], opts: { cwd?: string }) => {
    const child = makeChild();
    spawned.push({ args, child, cwd: opts.cwd });
    const fresh = argAfter(args, "--session-id");
    if (fresh !== undefined) fs.writeFileSync(path.join(folder, `${fresh}.jsonl`), "{}\n");
    return child;
  }) as never);
});

afterEach(() => {
  fs.rmSync(projects, { recursive: true, force: true });
});

const KEY = normalizeStoreSessionKey("project:main:test");

function input(over: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-sonnet",
    history: [],
    turn: "t1",
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    workingDir: "/proj",
    systemContext: { stable: "SYSTEM", variable: "" },
    ...over,
  } as AttemptInput;
}

/** The history the n-th turn (1-based) is given: n-1 earlier pairs. */
const historyBefore = (n: number): AttemptInput["history"] =>
  Array.from({ length: n - 1 }, (_, i) => [
    { role: "user" as const, content: `t${i + 1}` },
    { role: "assistant" as const, content: `a${i + 1}` },
  ]).flat();
const turnInput = (n: number, over: Partial<AttemptInput> = {}) =>
  input({ turn: `t${n}`, history: historyBefore(n), ...over });

function newExecutor(logger = new InMemoryStructuredLogger(), over: { warmIdleMs?: number | null; mcp?: ReturnType<typeof stubMcp> } = {}) {
  const ex = new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: over.mcp ?? stubMcp(),
    locale: "ko",
    logger,
    cliProjectsDir: projects,
    ...(over.warmIdleMs === null ? {} : { warmIdleMs: over.warmIdleMs ?? 60_000 }),
  });
  return { ex, logger };
}
const logs = (logger: InMemoryStructuredLogger, event: string) => logger.snapshot().filter((e) => e.event === event);
const discards = (logger: InMemoryStructuredLogger) =>
  logs(logger, "claudecode.warm.discarded").map((e) => (e as { reason?: string }).reason);
const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
const userLineOf = (raw: unknown) => JSON.parse(String(raw)) as { type: string; message: { role: string; content: string } };

describe("claudecode 대화 프로세스 살려 두기 (T-1918)", () => {
  it("E1 대화 자리의 세 턴은 프로세스 하나로 돈다 — 첫 spawn 에 --input-format stream-json, 턴마다 사용자 줄 하나", async () => {
    const { ex, logger } = newExecutor();
    for (let n = 1; n <= 3; n++) {
      const out = await ex.execute(turnInput(n));
      expect(out.assistantText).toBe("done");
    }
    expect(spawned).toHaveLength(1);
    const { args, child } = spawned[0]!;
    expect(argAfter(args, "--input-format")).toBe("stream-json");
    expect(argAfter(args, "--output-format")).toBe("stream-json");
    expect(argAfter(args, "--session-id")).toBeDefined();
    expect(child.stdin.write).toHaveBeenCalledTimes(3);
    expect(child.stdin.end).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    for (const call of child.stdin.write.mock.calls) {
      const raw = String(call[0]);
      expect(raw.endsWith("\n")).toBe(true);
      const line = userLineOf(raw);
      expect(line.type).toBe("user");
      expect(line.message.role).toBe("user");
    }
    expect(logs(logger, "claudecode.warm.reuse")).toHaveLength(2);
  });

  it("X4 T-2001 살려 두는 프로세스도 '한마디 하라' 안내를 끈 환경으로 뜬다", async () => {
    vi.stubEnv("CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS", undefined);
    try {
      const { ex } = newExecutor();
      await ex.execute(turnInput(1));
      await ex.execute(turnInput(2));
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const env = (mockSpawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env!;
      expect(env["CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS"]).toBe("1000");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("PM-06 B1·D3 T-2236 살려 두는 프로세스도 @경로 펼침을 끈 환경과 모든 읽기 금지로 뜬다", async () => {
    vi.stubEnv("CLAUDE_CODE_DISABLE_ATTACHMENTS", "0");
    try {
      const { ex } = newExecutor();
      await ex.execute(turnInput(1));
      await ex.execute(turnInput(2));
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const env = (mockSpawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv }).env!;
      expect(env["CLAUDE_CODE_DISABLE_ATTACHMENTS"]).toBe("1");
      expect(JSON.parse(argAfter(spawned[0]!.args, "--settings")!).permissions.deny).toContain("Read(//**)");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("D4 T-2236 글 속 @ 는 바꾸지 않는다 — 이메일과 @경로가 원문 그대로 간다", async () => {
    const turn = '메일 a@example.com, @/private/tmp/x.txt, @"/a b.txt"';
    const { ex } = newExecutor();
    await ex.execute({ ...turnInput(1), turn });
    expect(userLineOf(spawned[0]!.child.stdin.write.mock.calls[0]![0]).message.content).toContain(turn);
  });

  it("E2 다시 쓰는 턴은 이번 턴만 보낸다 — 지난 턴을 통째로 다시 싣지 않는다", async () => {
    const { ex } = newExecutor();
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(2));
    const writes = spawned[0]!.child.stdin.write.mock.calls.map((c) => userLineOf(c[0]).message.content);
    expect(writes[0]).toContain("Human: t1");
    expect(writes[1]).toBe("t2");
  });

  it("TD-11 살려 둔 프로세스의 다음 턴은 그 턴의 문맥 블록만 한 번 보낸다 — 어제의 날짜가 다시 실리지 않는다 (T-2019)", async () => {
    const { ex } = newExecutor();
    await ex.execute(turnInput(1, { systemContext: { stable: "SYSTEM", variable: "DAY-1" } }));
    await ex.execute(turnInput(2, { systemContext: { stable: "SYSTEM", variable: "DAY-2" } }));
    expect(spawned).toHaveLength(1);
    const second = userLineOf(spawned[0]!.child.stdin.write.mock.calls[1]![0]).message.content;
    expect(second.split("DAY-2").length - 1).toBe(1);
    expect(second).not.toContain("DAY-1");
    expect(second.split("<project_context>").length - 1).toBe(1);
    expect(second.endsWith("t2")).toBe(true);
  });

  it("E4 planCliSession 이 이어 갈 수 없다고 하면(기록 길이 불일치) 프로세스를 버리고 새 세션으로 띄운다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(3)); // history skipped a pair: length-mismatch
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(argAfter(spawned[1]!.args, "--session-id")).toBeDefined();
    expect(argAfter(spawned[1]!.args, "--resume")).toBeUndefined();
    expect(discards(logger)).toEqual(["plan-fresh"]);
  });

  it.each([
    ["시스템 프롬프트", { systemContext: { stable: "SYSTEM v2", variable: "" } }],
    ["모델", { model: "cc-haiku" }],
    ["샌드박스 인자", { kernel: { backend: "macos-seatbelt", spec: makeSandboxSpec({ writePaths: [os.tmpdir()] }) } }],
  ] as const)("E5 %s 이 바뀌면 프로세스를 버리고 --resume 으로 다시 띄운다", async (_label, over) => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    const firstId = argAfter(spawned[0]!.args, "--session-id");
    await ex.execute(turnInput(2, over as Partial<AttemptInput>));
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(argAfter(spawned[1]!.args, "--resume")).toBe(firstId);
    expect(argAfter(spawned[1]!.args, "--input-format")).toBe("stream-json");
    expect(discards(logger)).toEqual(["config-changed"]);
  });

  it("T-2314 작업 폴더가 없는 턴은 살려 둔 프로세스에도 보내지 않고 거부한다", async () => {
    const { ex } = newExecutor();
    await ex.execute(turnInput(1));
    await expect(ex.execute(turnInput(2, { workingDir: undefined }))).rejects.toThrow(/no working folder/);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.child.stdin.write).toHaveBeenCalledTimes(1);
  });

  it("E6 작업 폴더가 바뀌면 이어 가지 않으므로 프로세스를 버린다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(2, { workingDir: "/other" }));
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.cwd).toBe("/other");
    expect(discards(logger)).toEqual(["plan-fresh"]);
  });

  it("E7 다른 sponge 세션으로 옮겨 간 자리는 프로세스를 버린다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(2, { sessionId: "sess-2" }));
    expect(spawned).toHaveLength(2);
    expect(discards(logger)).toEqual(["plan-fresh"]);
  });

  it("E8 다시 쓰는 턴도 그 턴의 init 으로 검사한다 — init 없이 모델 출력이 오면 실패하고 프로세스를 버린다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    turns.push({ lines: [text("no init"), result("x")] });
    await expect(ex.execute(turnInput(2))).rejects.toThrow();
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(discards(logger)).toEqual(["turn-cut"]);
    await ex.execute(turnInput(3));
    expect(spawned).toHaveLength(2);
  });

  it("E8b 다시 쓰는 턴의 init 이 내장 도구를 광고하면 실패한다", async () => {
    const { ex } = newExecutor();
    await ex.execute(turnInput(1));
    turns.push({ lines: [init(["Bash", ...SPONGE_TOOLS]), text("x"), result("x")] });
    await expect(ex.execute(turnInput(2))).rejects.toThrow();
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
  });

  it("E9 도구 토큰은 살려 두는 동안 회수하지 않고, 버릴 때 한 번 회수한다", async () => {
    const mcp = stubMcp();
    const { ex } = newExecutor(undefined, { mcp });
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(2));
    expect(mcp.revoked).toEqual([]);
    await ex.endSession(KEY);
    expect(mcp.revoked).toEqual(["tok-1"]);
  });

  it("E10 중단된 턴 뒤에는 프로세스를 버리고 다음 턴은 새로 띄운다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    turns.push({ lines: [init()] });
    const ac = new AbortController();
    const run = ex.execute(turnInput(2, { abortSignal: ac.signal }));
    await flush();
    ac.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(discards(logger)).toEqual(["turn-cut"]);
    await ex.execute(turnInput(3));
    expect(spawned).toHaveLength(2);
  });

  it.each<[string, TurnScript]>([
    ["실패 result", { lines: [init(), failed] }],
    ["턴 중 종료", { lines: [init()], closeAfter: 1 }],
    ["빈 답", { lines: [init(), result("")] }],
  ])("E11 %s 뒤에는 프로세스를 버린다", async (_label, script) => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    turns.push(script);
    await Promise.resolve(ex.execute(turnInput(2))).catch(() => undefined);
    await flush();
    expect(discards(logger)).toEqual(["turn-cut"]);
    await ex.execute(turnInput(3));
    expect(spawned).toHaveLength(2);
  });

  it.each([
    ["예약 실행", { sessionKey: normalizeStoreSessionKey("project:main:cron:job-1") }],
    ["서브에이전트", { sessionKey: normalizeStoreSessionKey("project:main:subagent:s1") }],
    ["한 번짜리 호출", { toolsDisabled: true }],
  ] as const)("E15 %s 은 살려 두지 않는다 — 글 입력 뒤 표준 입력을 닫는다", async (_label, over) => {
    const { ex, logger } = newExecutor();
    // A run without tools must see zero advertised tools in its `init`.
    if ("toolsDisabled" in over) turns.push({ lines: [init([]), result()] }, { lines: [init([]), result()] });
    await ex.execute(turnInput(1, over as Partial<AttemptInput>));
    await ex.execute(turnInput(2, over as Partial<AttemptInput>));
    expect(spawned).toHaveLength(2);
    for (const { args, child } of spawned) {
      expect(args).not.toContain("--input-format");
      expect(child.stdin.end).toHaveBeenCalled();
      expect(() => JSON.parse(String(child.stdin.write.mock.calls[0]![0]))).toThrow();
    }
    expect(logs(logger, "claudecode.warm.reuse")).toHaveLength(0);
  });

  it("E18 warmIdleMs 없이 만든 실행기는 run 마다 띄운다", async () => {
    const { ex } = newExecutor(undefined, { warmIdleMs: null });
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(2));
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.args).not.toContain("--input-format");
    expect(argAfter(spawned[1]!.args, "--resume")).toBe(argAfter(spawned[0]!.args, "--session-id"));
  });

  it("E19 세션 끝은 살려 둔 프로세스를 먼저 죽이고, 그 뒤 CLI 세션 기록을 지운다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    const id = argAfter(spawned[0]!.args, "--session-id")!;
    let existedAtKill: boolean | undefined;
    spawned[0]!.child.kill.mockImplementation(() => {
      existedAtKill = fs.existsSync(path.join(folder, `${id}.jsonl`));
      setImmediate(() => spawned[0]!.child.close(null));
      return true;
    });
    await ex.endSession(KEY);
    expect(existedAtKill).toBe(true);
    expect(fs.existsSync(path.join(folder, `${id}.jsonl`))).toBe(false);
    expect(discards(logger)).toEqual(["session-end"]);
    const events = logger.snapshot().map((e) => e.event);
    expect(events.indexOf("claudecode.warm.discarded")).toBeLessThan(events.indexOf("claudecode.session.discarded"));
  });

  it("E20 종료는 모든 키의 살려 둔 프로세스를 죽인다", async () => {
    const { ex, logger } = newExecutor();
    const other = normalizeStoreSessionKey("project:main:other");
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(1, { sessionKey: other }));
    await ex.endAll();
    expect(spawned.every((s) => s.child.kill.mock.calls.length > 0)).toBe(true);
    expect(discards(logger)).toEqual(["shutdown", "shutdown"]);
  });

  it("E21 한 키의 세션 끝은 다른 키의 프로세스를 건드리지 않는다", async () => {
    const { ex } = newExecutor();
    const other = normalizeStoreSessionKey("project:main:other");
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(1, { sessionKey: other }));
    await ex.endSession(KEY);
    expect(spawned[1]!.child.kill).not.toHaveBeenCalled();
    await ex.execute(turnInput(2, { sessionKey: other }));
    expect(spawned).toHaveLength(2);
  });

  it("E23 그림이 간 턴 뒤에는 프로세스를 버리고 그 CLI 세션 기록을 지운다", async () => {
    const { ex, logger } = newExecutor();
    turns.push({ lines: [init(), toolUse, pictureResult, result("seen")] });
    await ex.execute(turnInput(1));
    const id = argAfter(spawned[0]!.args, "--session-id")!;
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(fs.existsSync(path.join(folder, `${id}.jsonl`))).toBe(false);
    expect(discards(logger)).toEqual(["picture"]);
    await ex.execute(turnInput(2));
    expect(spawned).toHaveLength(2);
    expect(argAfter(spawned[1]!.args, "--session-id")).toBeDefined();
  });

  it("E24 쉬는 동안 줄을 내면 버리고, 다음 턴은 --resume 으로 다시 띄워 답한다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    spawned[0]!.child.emitLines([text("stray")]);
    await flush();
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(discards(logger)).toEqual(["idle-line"]);
    const out = await ex.execute(turnInput(2));
    expect(out.assistantText).toBe("done");
    expect(argAfter(spawned[1]!.args, "--resume")).toBe(argAfter(spawned[0]!.args, "--session-id"));
    expect(JSON.stringify(logger.snapshot())).not.toContain("stray");
  });

  it("E24b 쉬는 동안 프로세스가 끝나면 버리고, 다음 턴은 --resume 으로 다시 띄운다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    spawned[0]!.child.close(0);
    await flush();
    expect(discards(logger)).toEqual(["exited"]);
    await ex.execute(turnInput(2));
    expect(spawned).toHaveLength(2);
    expect(argAfter(spawned[1]!.args, "--resume")).toBe(argAfter(spawned[0]!.args, "--session-id"));
  });

  it("E25 같은 키 두 run 이 겹치면 한 프로세스에 함께 쓰지 않는다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    const [a, b] = await Promise.all([ex.execute(turnInput(2)), ex.execute(turnInput(2))]);
    expect(a.assistantText).toBe("done");
    expect(b.assistantText).toBe("done");
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.child.stdin.write).toHaveBeenCalledTimes(2);
    expect(spawned[1]!.child.stdin.write).toHaveBeenCalledTimes(1);
    expect(discards(logger)).toEqual(["replaced"]);
  });

  it("E26 다시 쓰는 턴의 usage 는 그 턴 result 값이고 청크도 그 턴 것만 온다", async () => {
    const { ex } = newExecutor();
    await ex.execute(turnInput(1));
    turns.push({ lines: [init(), text("second"), result("second", { input_tokens: 4, output_tokens: 5, cache_read_input_tokens: 100 })] });
    const chunks: string[] = [];
    const out = await ex.execute(turnInput(2, { onChunk: (c) => chunks.push(c) }));
    expect(out.usage).toMatchObject({ inputTokens: 4, outputTokens: 5, cacheReadTokens: 100 });
    expect(chunks.join("")).toContain("second");
    expect(chunks.join("")).not.toContain("done");
  });

  it("P3 말 없는 시간(주입값)이 지나면 버리고, 다음 턴은 --resume 으로 다시 띄운다", async () => {
    const { ex, logger } = newExecutor(undefined, { warmIdleMs: 30 });
    await ex.execute(turnInput(1));
    expect(spawned[0]!.child.kill).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 80));
    expect(spawned[0]!.child.kill).toHaveBeenCalled();
    expect(discards(logger)).toEqual(["idle"]);
    await ex.execute(turnInput(2));
    expect(argAfter(spawned[1]!.args, "--resume")).toBe(argAfter(spawned[0]!.args, "--session-id"));
  });
});

describe("종료·세션 끝과 놓아준 앞 프로세스, 띄우기 직전의 종료 (T-2278)", () => {
  /** The CLI ignores SIGTERM: only SIGKILL ends it. Notes whether the record was still there when it closed. */
  function stubborn(i: number, record: string, seen: boolean[]): Child {
    const { child } = spawned[i]!;
    child.kill = vi.fn((signal?: string) => {
      if (signal === "SIGKILL") setImmediate(() => child.close(null));
      return true;
    });
    child.once("close", () => seen.push(fs.existsSync(record)));
    return child;
  }
  const sigkills = (child: Child) => child.kill.mock.calls.filter((c) => c[0] === "SIGKILL").length;

  /** One conversation whose first process was let go for a changed system prompt and still runs beside the second. */
  async function twoProcesses() {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    const id = argAfter(spawned[0]!.args, "--session-id")!;
    const record = path.join(folder, `${id}.jsonl`);
    const seen: boolean[] = [];
    const first = stubborn(0, record, seen);
    await ex.execute(turnInput(2, { systemContext: { stable: "OTHER", variable: "" } }));
    expect(argAfter(spawned[1]!.args, "--resume")).toBe(id);
    const second = stubborn(1, record, seen);
    return { ex, logger, record, seen, first, second };
  }

  it("P1 멈추면 같은 CLI 세션의 두 프로세스를 모두 SIGKILL 하고, 둘 다 끝난 뒤 기록을 지운다", async () => {
    const { ex, logger, record, seen, first, second } = await twoProcesses();
    await ex.endAll();
    expect([sigkills(first), sigkills(second)]).toEqual([1, 1]);
    expect(seen).toEqual([true, true]);
    expect(fs.existsSync(record)).toBe(false);
    expect(logs(logger, "claudecode.session.shutdown_killed")).toEqual([expect.objectContaining({ killed: 2 })]);
  });

  it("P2 세션 끝은 놓아준 앞 프로세스가 끝날 때까지도 기록을 지우지 않는다", async () => {
    const { ex, record, first, second } = await twoProcesses();
    const ending = ex.endSession(KEY);
    second.close(0);
    await flush();
    expect(fs.existsSync(record)).toBe(true);
    first.close(0);
    await ending;
    expect(fs.existsSync(record)).toBe(false);
    expect(sigkills(first)).toBe(0);
  });

  it.each(["abort", "endAll", "endAllNow"] as const)(
    "A1·A2 살려 둘 프로세스를 띄우기 전에 %s 가 오면 띄우지 않고 임시 파일·토큰을 치운다",
    async (how) => {
      const written: string[] = [];
      const realWrite = fsPromises.writeFile;
      const spy = vi.spyOn(fsPromises, "writeFile").mockImplementation((async (...args: Parameters<typeof realWrite>) => {
        written.push(String(args[0]));
        await realWrite(...args);
      }) as typeof realWrite);
      syncBuiltinESMExports();
      const mcp = stubMcp();
      const { ex, logger } = newExecutor(undefined, { mcp });
      const abort = new AbortController();
      try {
        // Long enough to go to the CLI as a file, so both temporary files are made.
        const systemContext = { stable: "S".repeat(5_000), variable: "" };
        const run = ex.execute(turnInput(1, { abortSignal: abort.signal, systemContext }));
        expect(mockSpawn).not.toHaveBeenCalled();
        if (how === "abort") abort.abort();
        else void ex[how]();
        await expect(run).rejects.toMatchObject({ name: "AbortError" });
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mcp.revoked).toEqual(["tok-1"]);
      expect(written).toHaveLength(2);
      expect(written.filter((p) => fs.existsSync(p))).toEqual([]);
      expect(logs(logger, "claudecode.session.discard_failed")).toHaveLength(0);
    },
  );
});
