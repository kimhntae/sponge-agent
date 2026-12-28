import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import messages from "../../../../src/contracts/model-copy/messages.json" with { type: "json" };

// T-1928 — 한 번짜리 호출(toolsDisabled)이 system prompt 없이 오면 claudecode 는 자기 고정 문구를 --system-prompt 로 준다.
// CLI 기본 프롬프트(작업 폴더의 에이전트)와 환경 블록 아래에서 /compact 요약이 그 폴더를 대화의 위치로 적었다.
// 대화 run·호출자가 준 system prompt 는 그대로다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";

const ONESHOT = messages.claudecodeOneshot.systemPrompt;
const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

const order: string[] = [];
let spawned: Array<{ args: string[]; child: Child }> = [];
let tmp: string;

/** Answers once per stdin write (a kept process gets one write per turn), and closes when its input ends. */
function makeChild(toolsDisabled: boolean): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 3;
  let closed = false;
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    child.emit("close", code);
  };
  const init = toolsDisabled
    ? JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] })
    : claudeInitLine();
  const result = JSON.stringify({ type: "result", subtype: "success", result: "ok", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
  child.stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(() => {
      setImmediate(() => {
        if (closed) return;
        for (const line of [init, result]) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
      });
      return true;
    }),
    end: vi.fn(() => {
      setImmediate(() => setImmediate(() => close(0)));
    }),
  });
  child.kill = vi.fn(() => {
    setImmediate(() => close(null));
    return true;
  });
  return child;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t1928-"));
  spawned = [];
  order.length = 0;
  mockSpawn.mockReset();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function newExecutor(warm: boolean) {
  return new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: stubMcp(),
    locale: "ko",
    cliProjectsDir: tmp,
    ...(warm ? { warmIdleMs: 60_000 } : {}),
  });
}

async function run(over: Partial<AttemptInput>, opts: { warm?: boolean } = {}) {
  const toolsDisabled = over.toolsDisabled === true;
  mockSpawn.mockImplementation(((_cmd: string, args: string[]) => {
    order.push("spawn");
    const child = makeChild(toolsDisabled);
    spawned.push({ args, child });
    return child;
  }) as never);
  const sent: SentPrompt[] = [];
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-haiku",
    history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "answer" }],
    turn: "Summarize the conversation so far.",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    workingDir: tmp,
    onPromptSent: (value) => {
      order.push("sent");
      sent.push(value);
    },
    ...over,
  };
  const ex = newExecutor(opts.warm === true);
  await ex.execute(input);
  const { args, child } = spawned[0]!;
  const stdin = child.stdin.write.mock.calls.map((c) => String(c[0])).join("");
  return { sent, args, stdin };
}

const argAfter = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

describe("claudecode 한 번짜리 호출의 system prompt (T-1928)", () => {
  it("OS-1 toolsDisabled · systemContext 없음 → --system-prompt 가 카탈로그의 한 번짜리 문구", async () => {
    const { args } = await run({ toolsDisabled: true });
    expect(argAfter(args, "--system-prompt")).toBe(ONESHOT);
    expect(args).not.toContain("--system-prompt-file");
  });

  it("OS-2 onPromptSent 는 실제 보낸 한 번짜리 문구와 stdin 을 spawn 전에 알린다", async () => {
    const { sent, stdin } = await run({ toolsDisabled: true });
    expect(sent).toEqual([{ kind: "prompt", systemPrompt: ONESHOT, prompt: stdin }]);
    expect(order).toEqual(["sent", "spawn"]);
  });

  it("OS-2b toolsDisabled · 빈 stable → 없음과 같다", async () => {
    const { args, sent } = await run({ toolsDisabled: true, systemContext: { stable: "", variable: "" } });
    expect(argAfter(args, "--system-prompt")).toBe(ONESHOT);
    expect(sent[0]).toMatchObject({ kind: "prompt", systemPrompt: ONESHOT });
  });

  for (const warm of [false, true]) {
    for (const systemContext of [undefined, { stable: "", variable: "" }]) {
      it(`OS-3 대화 run(warm ${warm ? "켬" : "끔"}, stable ${systemContext ? "빈 값" : "없음"}) 에는 붙지 않는다`, async () => {
        const { args, sent, stdin } = await run(systemContext ? { systemContext } : {}, { warm });
        expect(args).not.toContain("--system-prompt");
        expect(args).not.toContain("--system-prompt-file");
        // A kept process reads the turn as a stream-json line, so only the reported system prompt is compared here.
        expect(sent).toHaveLength(1);
        const reported = sent[0]!;
        expect(reported.kind === "prompt" ? reported.systemPrompt : "not a prompt report").toBeUndefined();
        expect(args.join("\n")).not.toContain(ONESHOT);
        expect(stdin).not.toContain(ONESHOT);
      });
    }
  }

  it("OS-4 호출자가 준 system prompt 를 덮지 않는다", async () => {
    const { args, sent, stdin } = await run({ toolsDisabled: true, systemContext: { stable: "CALLER", variable: "V" } });
    expect(argAfter(args, "--system-prompt")).toBe("CALLER");
    expect(sent[0]).toMatchObject({ kind: "prompt", systemPrompt: "CALLER" });
    expect(args.join("\n")).not.toContain(ONESHOT);
    expect(stdin).not.toContain(ONESHOT);
  });

  it("OS-5 4,096바이트를 넘는 호출자 system prompt 는 지금처럼 파일로, 알림은 원문", async () => {
    const big = "S".repeat(5_000);
    const { args, sent } = await run({ toolsDisabled: true, systemContext: { stable: big, variable: "" } });
    expect(argAfter(args, "--system-prompt-file")).toMatch(/sponge-sp-/);
    expect(args).not.toContain("--system-prompt");
    expect(sent[0]).toMatchObject({ kind: "prompt", systemPrompt: big });
  });
});
