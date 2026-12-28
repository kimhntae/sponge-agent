/**
 * T-2375 — 화면과 스크롤백을 직접 지울 때마다, 지우기 **전에** `forgetFrame` 을 한 번 부른다. 줄 단위 갱신은 앞 프레임과
 * 같은 줄을 다시 쓰지 않으므로, 빠진 경로가 하나 있으면 그 뒤 화면에 빈 줄이 남는다.
 *
 * `repl-app-attempt-restart.test.ts` 와 같은 하네스 — 실제 Ink 로 ReplApp 을 그리고 지우기 순서를 센다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";

const RESET = "\x1B[2J\x1B[3J\x1B[H";

function mount() {
  const noop = (): void => {};
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
  /** 부를 때마다 그때까지 쓴 길이. */
  const forgotAt: number[] = [];
  const emitter = new EventEmitter<ReplEvents>();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(),
      onShellCommand: vi.fn(),
      onRespondPermission: vi.fn(),
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      forgetFrame: () => void forgotAt.push(written.length),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  emitter.emit("workspaceChanged", "/tmp/ws");
  return {
    app,
    stdout,
    emitter,
    forgotAt,
    resetsAt: (): number[] => {
      const at: number[] = [];
      for (let i = written.indexOf(RESET); i !== -1; i = written.indexOf(RESET, i + 1)) at.push(i);
      return at;
    },
    resize: (next: { columns?: number; rows?: number }): void => {
      Object.assign(stdout, next);
      stdout.emit("resize");
    },
  };
}

type Mounted = ReturnType<typeof mount>;

const tick = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 호출 수가 지우기 수와 같고, n 번째 호출이 n 번째 지우기보다 앞이며 그 앞 지우기보다 뒤다. */
function expectForgetBeforeEachReset(m: Mounted): void {
  const resets = m.resetsAt();
  expect(resets.length).toBeGreaterThan(0);
  expect(m.forgotAt).toHaveLength(resets.length);
  m.forgotAt.forEach((at, index) => {
    expect(at).toBeLessThanOrEqual(resets[index]!);
    if (index > 0) expect(at).toBeGreaterThan(resets[index - 1]!);
  });
}

let mounted: Mounted | undefined;
afterEach(() => {
  mounted?.app.unmount();
  mounted = undefined;
});

const PATHS: { name: string; run: (m: Mounted) => Promise<void> }[] = [
  { name: "폭 변경", run: async (m) => m.resize({ columns: 90 }) },
  { name: "다른 창의 /clear", run: async (m) => void m.emitter.emit("sessionCleared", "elsewhere") },
  { name: "/resume 복원", run: async (m) => void m.emitter.emit("sessionRestored", [], "resume") },
  { name: "/project 전환", run: async (m) => void m.emitter.emit("sessionRestored", [], "switch") },
  {
    name: "찍은 줄을 버리는 다시 쓰기(failover)",
    run: async (m) => {
      m.emitter.emit("runStart", "run-1");
      m.emitter.emit("chunk", "앞 시도", "앞 시도");
      m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "sleep 20" });
      m.emitter.emit("toolDone", "run-1", "t1", "killed", true);
      m.emitter.emit("systemMessage", "실패 → 다음 후보로", "warning", undefined);
      await tick();
      m.emitter.emit("attemptRestart", "run-1");
    },
  },
];

describe("T-2375 ReplApp — 화면을 직접 지우기 전에 앞 프레임을 잊게 한다", () => {
  it("G1 첫 화면을 여는 것만으로는 부르지 않는다", async () => {
    const m = (mounted = mount());
    await tick(200);
    expect(m.resetsAt()).toHaveLength(0);
    expect(m.forgotAt).toHaveLength(0);
  });

  for (const path of PATHS) {
    it(`G2 ${path.name} — 지우기마다 그 앞에서 한 번`, async () => {
      const m = (mounted = mount());
      await tick();
      await path.run(m);
      await tick();
      expectForgetBeforeEachReset(m);
    });
  }

  it("G3 높이만 줄이면 지우지도 부르지도 않는다", async () => {
    const m = (mounted = mount());
    await tick();
    m.resize({ rows: 30 });
    await tick(200);
    expect(m.resetsAt()).toHaveLength(0);
    expect(m.forgotAt).toHaveLength(0);
  });
});
