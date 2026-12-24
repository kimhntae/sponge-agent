/**
 * 실행 중 승인 창이 터미널 높이를 넘지 않아 Ink 가 화면 전체를 다시 쓰지 않는다 — T-1158
 * run 20261108_t1158-confirm-dialog-fits §5 F-R1~F-R5.
 *
 * T-1163 의 피커 케이스(R1~R4)도 같은 하네스로 아래에 둔다.
 *
 * 실제 Ink(비 debug, TTY 흉내 stdout)로 ReplApp 을 그린다. Ink 는 살아 있는 출력이 터미널 행 수를 넘으면 프레임마다
 * 화면 전체를 지운다 — Ink 7 은 `clearTerminal`(`\x1b[2J`), Ink 8 은 `homeAndEraseDown`(`\x1b[1;1H\x1b[J`, T-1954).
 * 하네스는 둘 다 같은 "전체 지우기" 하나로 센다 — 그 시퀀스가 타이머가 도는 동안 다시 나오지 않는지가 합격선이다.
 * 타이머는 진짜 시간으로 돌린다(가짜 타이머가 공유 워커에 남는 것을 피한다).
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
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const CLEAR = "\u001b[2J";
// Ink 8's full clear (exported by Ink as `homeAndEraseDown`); recorded as CLEAR so the cases count one kind of full clear.
const INK8_FULL_CLEAR = "\u001b[1;1H\u001b[J";
const DIFF = Array.from({ length: 40 }, (_, i) => `+ changed line ${i} of the crawl memory file, long enough to matter`);
// A 40-line body: a rollback question has the shape the skill re-approval window had before T-1179 removed it.
const BODY40: PermissionChallengeParams = {
  command: "Roll back?",
  kind: "rollback",
  toolName: "rollback",
  scopes: ["once"],
  rollback: { project: "crawl", file: "memory.md", sources: ["web_fetch"], lines: DIFF.map((l) => l.slice(2)), changedSince: false },
};

type FakeStdout = PassThrough & { columns: number; rows: number; isTTY: boolean };

function mount(size: { rows: number; columns: number }) {
  const noop = (): void => {};
  const stdout = new PassThrough() as FakeStdout;
  stdout.columns = size.columns;
  stdout.rows = size.rows;
  stdout.isTTY = true;
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString().replaceAll(INK8_FULL_CLEAR, CLEAR);
  });
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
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
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  return {
    app,
    stdout,
    emitter,
    written: () => written,
    clears: () => written.split(CLEAR).length - 1,
    press: (keys: string) => stdin.write(keys),
    resize: (next: { rows?: number; columns?: number }) => {
      if (next.rows !== undefined) stdout.rows = next.rows;
      if (next.columns !== undefined) stdout.columns = next.columns;
      stdout.emit("resize");
    },
  };
}

/** Puts the screen in a run with every live line on, then asks the 40-line skill re-approval. */
function runWithApproval(m: ReturnType<typeof mount>): void {
  m.emitter.emit("runStart", "run-1");
  m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "curl -s https://news.example" });
  m.emitter.emit("toolStart", "run-1", "t2", "web_fetch", { url: "https://news.example/a" });
  m.emitter.emit("chunk", "기사 목록을 정리하는 중입니다.", "기사 목록을 정리하는 중입니다.");
  m.emitter.emit("permissionChallenge", "req-1", BODY40);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ReplApp — 실행 중 승인 창이 터미널 높이에 맞는다 (T-1158)", () => {
  let current: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("F-R3·F-R4 30행 창에서 본문 40줄 승인 창이 떠도 타이머가 도는 동안 화면 전체 지우기가 없다", async () => {
    const m = (current = mount({ rows: 30, columns: 80 }));
    runWithApproval(m);
    await vi.waitFor(() => expect(m.written()).toMatch(/줄 더/));
    const before = m.clears();
    await sleep(1200); // spinner 80ms, blink 500ms, elapsed 1s
    expect(m.clears() - before).toBe(0);
    expect(m.clears()).toBe(0);
    expect(m.written()).toContain(cliText("ko").confirm.rollbackOnce);
  });

  // The frame drawn for 30 rows is taller than 20, so Ink itself clears while it redraws for the new height (the
  // resize frame and the frame leaving the overflow — twice, measured). What must not happen is the clear repeating
  // on every tick once the window was fitted again.
  it("F-R1 높이만 줄면 다시 맞추고, 그 뒤 타이머가 도는 동안 화면 전체 지우기가 없다", async () => {
    const m = (current = mount({ rows: 30, columns: 80 }));
    runWithApproval(m);
    await vi.waitFor(() => expect(m.written()).toMatch(/줄 더/));
    const shownAt30 = DIFF.filter((line) => m.written().includes(line)).length;
    const mark = m.written().length;
    m.resize({ rows: 20 });
    await vi.waitFor(() => expect(m.written().slice(mark)).toMatch(/줄 더/));
    await sleep(200);
    const afterResize = m.written().slice(mark);
    expect(afterResize.split(CLEAR).length - 1).toBeLessThanOrEqual(2);
    const lastFrame = afterResize.slice(afterResize.lastIndexOf(CLEAR) + 1);
    expect(DIFF.filter((line) => lastFrame.includes(line)).length).toBeLessThan(shownAt30);
    const settled = m.written().length;
    await sleep(1200);
    expect(m.written().slice(settled)).not.toContain(CLEAR);
  });

  it("F-R2 폭이 바뀌면 지금처럼 화면을 리셋한다", async () => {
    const m = (current = mount({ rows: 30, columns: 80 }));
    runWithApproval(m);
    await vi.waitFor(() => expect(m.written()).toMatch(/줄 더/));
    const mark = m.written().length;
    m.resize({ columns: 70 });
    await vi.waitFor(() => expect(m.written().slice(mark)).toContain(CLEAR));
  });

  it("F-R5 승인 창이 없으면 '더' 줄도 없고 입력 줄이 그대로다", async () => {
    const m = (current = mount({ rows: 30, columns: 80 }));
    m.emitter.emit("runStart", "run-1");
    await sleep(300);
    expect(m.written()).not.toMatch(/줄 더/);
    expect(m.clears()).toBe(0);
  });
});

// ---- T-1163: 피커도 터미널 높이 안에 그린다 (run 20261109_t1163-picker-scroll-window §5 R1~R4) ----

const DOWN = "\u001B[B";
const MODELS40: ModelProfileEntry[] = Array.from(
  { length: 40 },
  (_, i) => ({ profileId: `p-${i}`, provider: "anthropic", model: `model-${i}`, isDefault: i === 0 }) as ModelProfileEntry,
);
const SKILLS40 = Array.from({ length: 40 }, (_, i) => ({ name: `skill-${i}`, tier: "active" as const, description: `설명 ${i}` }));
const SESSIONS40 = Array.from({ length: 40 }, (_, i) => ({ sessionId: `s-${i}`, closedAt: "2026-11-09T03:04:00.000Z", preview: `미리보기 ${i}` }));
const PROJECTS40 = Array.from({ length: 40 }, (_, i) => ({ name: `proj-${i}`, tier: "active" as const }));

const PICKERS: { name: string; open: (m: ReturnType<typeof mount>) => void; last: string }[] = [
  { name: "스킬", open: (m) => m.emitter.emit("skillsReceived", SKILLS40), last: "skill-39" },
  { name: "/project", open: (m) => m.emitter.emit("projectPrompt", { kind: "pick", mode: "use", title: "프로젝트 선택", entries: PROJECTS40 }), last: "proj-39" },
  { name: "/resume", open: (m) => m.emitter.emit("sessionsReceived", SESSIONS40), last: "미리보기 39" },
  { name: "/model", open: (m) => m.emitter.emit("modelsReceived", MODELS40, true), last: "model-39" },
];

/** Presses ↓ 40 times, one key per input chunk (a burst would be read as one key), then lets the timers run. */
async function pressDown(m: ReturnType<typeof mount>, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    m.press(DOWN);
    await sleep(15);
  }
}

async function scrollToEnd(m: ReturnType<typeof mount>, last: string): Promise<void> {
  await pressDown(m, 40);
  await vi.waitFor(() => expect(m.written()).toContain(last));
  await sleep(1200);
}

describe("ReplApp — 피커가 터미널 높이에 맞는다 (T-1163)", () => {
  let current: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  for (const picker of PICKERS) {
    it(`R1 ${picker.name} 피커 40개를 20행 창에서 열고 끝까지 내려도 화면 전체 지우기가 없다`, async () => {
      const m = (current = mount({ rows: 20, columns: 80 }));
      await sleep(100);
      const before = m.clears();
      picker.open(m);
      await vi.waitFor(() => expect(m.written()).toMatch(/아래 \d+개/));
      await scrollToEnd(m, picker.last);
      expect(m.clears() - before).toBe(0);
    });
  }

  it("R2 실행 중(도구 둘·답 조각)에 연 피커도 화면 전체 지우기가 없다", async () => {
    const m = (current = mount({ rows: 20, columns: 80 }));
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("toolStart", "run-1", "t1", "bash", { command: "curl -s https://news.example" });
    m.emitter.emit("toolStart", "run-1", "t2", "web_fetch", { url: "https://news.example/a" });
    m.emitter.emit("chunk", "기사 목록을 정리하는 중입니다.", "기사 목록을 정리하는 중입니다.");
    await sleep(100);
    const before = m.clears();
    m.emitter.emit("modelsReceived", MODELS40, true);
    await vi.waitFor(() => expect(m.written()).toMatch(/아래 \d+개/));
    await scrollToEnd(m, "model-39");
    expect(m.clears() - before).toBe(0);
  });

  it("R3 피커가 열린 채 높이가 줄면 다시 맞추고, 그 뒤 지우기가 없다", async () => {
    const m = (current = mount({ rows: 20, columns: 80 }));
    m.emitter.emit("skillsReceived", SKILLS40);
    await vi.waitFor(() => expect(m.written()).toMatch(/아래 \d+개/));
    const mark = m.written().length;
    m.resize({ rows: 12 });
    await sleep(200);
    expect(m.written().slice(mark).split(CLEAR).length - 1).toBeLessThanOrEqual(2);
    const settled = m.written().length;
    await pressDown(m, 40);
    await vi.waitFor(() => expect(m.written().slice(settled)).toContain("skill-39"));
    await sleep(1200);
    expect(m.written().slice(settled)).not.toContain(CLEAR);
  });

  it("R3b (옛 TC-CHAT-43 의 5) 줄인 높이에서 ↑ 로 맨 위까지 돌아오고, Esc 뒤에는 입력 줄이 글자를 받는다", async () => {
    const m = (current = mount({ rows: 20, columns: 80 }));
    m.emitter.emit("skillsReceived", SKILLS40);
    await vi.waitFor(() => expect(m.written()).toMatch(/아래 \d+개/));
    await pressDown(m, 40);
    await vi.waitFor(() => expect(m.written()).toMatch(/아래 0개/));
    m.resize({ rows: 12 });
    await sleep(200);
    const up = m.written().length;
    for (let i = 0; i < 40; i += 1) {
      m.press("\u001B[A");
      await sleep(15);
    }
    await vi.waitFor(() => expect(m.written().slice(up)).toMatch(/위 0개/));
    const last = m.written().slice(m.written().lastIndexOf("위 0개") - 1500);
    expect(last).toContain("skill-0");
    m.press("\u001B");
    await sleep(200);
    const closed = m.written().length;
    m.press("typed-after");
    await vi.waitFor(() => expect(m.written().slice(closed)).toContain("typed-after"));
    expect(m.written().slice(closed)).not.toMatch(/위 \d+개/);
  });

  it("R4 시작 시 모델 불일치로 뜬 강제 모델 피커도 화면 전체 지우기가 없다", async () => {
    const m = (current = mount({ rows: 20, columns: 80 }));
    await sleep(100);
    const before = m.clears();
    m.emitter.emit("defaultModelMismatchBlocked", {
      savedProfileId: "p-gone",
      fallbackProfileId: "p-0",
      profiles: MODELS40,
      originalMessage: "안녕",
    });
    await vi.waitFor(() => expect(m.written()).toMatch(/아래 \d+개/));
    await scrollToEnd(m, "model-39");
    expect(m.clears() - before).toBe(0);
  });

  it("R5 안내 줄이 있는 /project 전환 피커도 열고 내리고 줄이는 동안 지우기가 없다 (T-2104)", async () => {
    const m = (current = mount({ rows: 20, columns: 80 }));
    await sleep(100);
    const before = m.clears();
    m.emitter.emit("projectPrompt", { kind: "pick", mode: "use", title: "프로젝트 선택", hint: "새로 만들기: /project new", entries: PROJECTS40 });
    await vi.waitFor(() => expect(m.written()).toMatch(/아래 \d+개/));
    await scrollToEnd(m, "proj-39");
    expect(m.clears() - before).toBe(0);
    const mark = m.written().length;
    m.resize({ rows: 12 });
    await sleep(200);
    expect(m.written().slice(mark).split(CLEAR).length - 1).toBeLessThanOrEqual(2);
    const settled = m.written().length;
    await sleep(1200);
    expect(m.written().slice(settled)).not.toContain(CLEAR);
  });
});
