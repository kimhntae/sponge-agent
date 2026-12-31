/**
 * T-2375 — 라이브 영역은 바뀐 줄만 다시 쓴다(`incrementalRendering`). 승인 창이 떠 있고 경과 초만 오를 때 창 줄을 지우지
 * 않고, 화면을 직접 지우는 경로 뒤에는 바뀌지 않은 줄도 모두 다시 나온다.
 *
 * 실제 `InkRenderer` 를 열고 제품이 준 render 옵션에 가짜 터미널만 더한다 — 옵션과 `forgetFrame` 배선이 함께 걸린다. 화면은
 * 쓴 바이트를 처음부터 `TerminalScreen` 에 먹여 읽는다. 글자 폭은 Ink 와 같은 `string-width` 라, 실제 터미널의 폭은
 * TC-CHAT-41 이 본다.
 */
import { PassThrough } from "node:stream";
import type { Instance, RenderOptions } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({ terminal: undefined as unknown, overrides: {} as object, app: undefined as unknown }));
vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    // 제품 옵션은 그대로 두고 터미널만 더한다. `overrides` 는 비교용 실행만 채운다.
    render: (node: Parameters<typeof actual.render>[0], options: RenderOptions): Instance => {
      const app = actual.render(node, { ...options, ...(harness.terminal as Partial<RenderOptions>), ...harness.overrides });
      harness.app = app;
      return app;
    },
  };
});

import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import type { PermissionChallengeParams } from "../../../../src/contracts/gateway/payloads.js";
import { TerminalScreen } from "../../../helpers/terminal-screen.js";

const CONFIRM = cliText("ko").confirm;
const CLEAR_ALL = "\u001b[2J\u001b[3J\u001b[H";
/** Ink 의 전체 지우기(`homeAndEraseDown`). */
const INK_FULL_CLEAR = "\u001b[1;1H\u001b[J";
const ERASE_LINE = "\u001b[2K";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const LEFT = "\u001b[D";
const BACKSPACE = "\u007f";
const ESC = "\u001b";
const WAIT = { timeout: 10_000, interval: 20 };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const challenge = (paths: string[]): PermissionChallengeParams => ({
  kind: "path",
  command: `touch ${paths.join(" ")}`,
  toolName: "bash",
  mode: "write",
  scopes: ["once", "session", "persistent"],
  paths: paths.map((path) => ({ path, mode: "write" as const })),
});

let opened: InkRenderer | undefined;
afterEach(() => {
  opened?.stop();
  opened = undefined;
  harness.overrides = {};
});

async function open(columns = 80, rows = 30) {
  const noop = (): void => {};
  const stdout = Object.assign(new PassThrough(), { columns, rows, isTTY: true, getColorDepth: () => 24 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  // 넓게 잡는다 — 폭은 Ink 가 지키므로 모형은 접을 일이 없고, 폭을 바꾸는 케이스도 한 모형으로 읽는다.
  const screen = new TerminalScreen(rows, 200);
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    written += text;
    screen.write(text);
  });
  harness.terminal = { stdout, stdin, patchConsole: false, interactive: true };
  const renderer = new InkRenderer({
    onInput: vi.fn(() => true), onPermissionRespond: noop, onFetchModels: noop, onSetModel: noop, onAbort: noop,
    onShellCommand: noop, onExit: noop, locale: "ko", model: "claude-x", version: "0.0.0",
  });
  opened = renderer;
  renderer.setWorkspaceDir("/tmp/ws");

  const all = (): string => screen.all().join("\n");
  const visible = (): string[] => screen.screen();
  const app = harness.app as Instance;
  /** 밀린 effect 와 미뤄 둔 그리기까지 끝난다. */
  const settled = (): Promise<void> => app.waitUntilRenderFlush();
  /**
   * 글자가 보이고, 그 화면이 키를 받을 준비가 될 때까지 기다린다 (T-2381). Ink 는 화면을 커밋에서 쓰고 `useInput` 의 구독은
   * 그 뒤 effect 에서 바꾼다. 그 틈에 누른 ↓ 는 피커가 아니라 아직 구독 중인 입력 줄이 받았다 — 키가 이미 갔으므로 누른
   * 뒤에 더 기다려서는 풀리지 않는다.
   */
  const shows = async (text: string): Promise<void> => {
    await vi.waitFor(() => expect(all()).toContain(text), WAIT);
    await settled();
  };
  const press = (keys: string): void => void stdin.write(keys);
  const resize = async (next: number): Promise<void> => {
    const mark = written.length;
    stdout.columns = next;
    stdout.emit("resize");
    await vi.waitFor(() => expect(written.slice(mark)).toContain(CLEAR_ALL), WAIT);
    await sleep(150);
  };
  await vi.waitFor(() => expect(all()).toContain("/help ·"), WAIT);
  await shows("❯");
  return { renderer, stdout, written: () => written, all, visible, shows, settled, press, resize };
}

type Window = Awaited<ReturnType<typeof open>>;

/** 첫 화면에 늘 있는 줄이 화면에 한 벌씩 있다. */
function expectFirstScreen(window: Window): void {
  const lines = window.visible();
  expect(lines.filter((line) => line.includes("/help ·"))).toHaveLength(1);
  expect(lines.filter((line) => line.includes("claude-x") && line.includes("모델"))).toHaveLength(1);
  expect(lines.filter((line) => line.includes("❯"))).toHaveLength(1);
  expect(lines.filter((line) => line.includes("tokens: "))).toHaveLength(1);
}

async function openApproval(window: Window, paths: string[]): Promise<void> {
  window.renderer.onRunStart("run-1");
  window.renderer.onToolStart("run-1", "t1", "bash", { command: `touch ${paths.join(" ")}` });
  window.renderer.showPermissionChallenge("req-1", challenge(paths));
  await window.shows(CONFIRM.deny);
}

describe("T-2375 라이브 영역 줄 단위 갱신", () => {
  it("L1 PM-05 승인 창이 떠 있고 경과 초만 오르면 상태줄만 다시 쓴다", async () => {
    const window = await open();
    await openApproval(window, ["/out/b01.txt"]);
    await window.shows("· 1s");
    const mark = window.written().length;
    const before = window.visible();
    await vi.waitFor(() => expect(window.visible().join("\n")).toContain("· 3s"), WAIT);
    const tick = window.written().slice(mark);
    expect(tick.length).toBeGreaterThan(0);
    for (const erase of [ERASE_LINE, CLEAR_ALL, "\u001b[2J", INK_FULL_CLEAR]) expect(tick).not.toContain(erase);
    expect(tick).not.toContain("b01.txt");
    expect(tick).not.toContain(CONFIRM.outsideTitle);
    const after = window.visible();
    expect(after).toHaveLength(before.length);
    const changed = after.flatMap((line, index) => (line === before[index] ? [] : [line]));
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain("· 3s");
  });

  it("L2 첫 화면에서 폭을 넓히고 좁혀도 배너·입력 줄·상태줄이 한 벌씩 남는다", async () => {
    const window = await open();
    await window.resize(100);
    expectFirstScreen(window);
    await window.resize(70);
    expectFirstScreen(window);
  });

  it("L3 `/clear` 뒤에도, 빈 대화에서 한 번 더 해도 첫 화면이 온전하다", async () => {
    const window = await open();
    window.renderer.showSystemMessage("옛-대화-줄-OLD");
    await window.shows("옛-대화-줄-OLD");
    for (let round = 0; round < 2; round++) {
      const mark = window.written().length;
      window.renderer.clearSession("elsewhere");
      await vi.waitFor(() => expect(window.written().slice(mark)).toContain(CLEAR_ALL), WAIT);
      await sleep(150);
      expectFirstScreen(window);
      expect(window.all()).not.toContain("옛-대화-줄-OLD");
    }
  });

  it("L4 PM-08 승인 창이 뜬 채 폭을 바꿔도 창 전체와 상태줄이 남는다", async () => {
    const window = await open();
    await openApproval(window, ["/out/b01.txt"]);
    await window.resize(100);
    const text = window.visible().join("\n");
    for (const part of [
      CONFIRM.outsideTitle, "/out/b01.txt", CONFIRM.scope.once, CONFIRM.scope.session, CONFIRM.scope.persistent,
      CONFIRM.deny, "tokens: ",
    ]) expect(text).toContain(part);
    expect(window.all().split(CONFIRM.outsideTitle)).toHaveLength(2);
  });
});

const ANSWER = "한글 답변 줄 🧽 ⚠️ 주의 ✅ 👨‍👩‍👧 가족 🇰🇷 국기 — 이어지는 긴 문장입니다.";

function streamAnswer(window: Window, runId: string, pieces: number, mark: string): void {
  window.renderer.onRunStart(runId);
  let full = "";
  for (let i = 0; i < pieces; i++) {
    const delta = `${ANSWER} (${i})\n\n`;
    full += delta;
    window.renderer.onChunk(delta, full);
  }
  window.renderer.onChunk(mark, full + mark);
  window.renderer.onRunEnd(runId, "completed");
}

/** 같은 사건 열을 돌려 단계마다 화면+스크롤백을 적는다. 경과 초 숫자는 지운다. */
async function walk(incremental: boolean): Promise<string[]> {
  harness.overrides = incremental ? {} : { incrementalRendering: false };
  const window = await open(100, 30);
  const seen: string[] = [];
  const note = async (): Promise<void> => {
    await sleep(300);
    await window.settled();
    seen.push(window.all().replace(/\b\d+s\b/g, "Ns"));
  };

  streamAnswer(window, "run-a", 3, "끝-A");
  await window.shows("끝-A");
  await note();

  window.press("\u001b[200~첫 줄 👨‍👩‍👧 한글\n둘째 줄 🇰🇷 ⚠️ 뒤\n셋째 줄\u001b[201~");
  await window.shows("셋째 줄");
  for (const key of [UP, LEFT, LEFT, "X", BACKSPACE, BACKSPACE]) {
    window.press(key);
    await sleep(60);
  }
  await note();

  window.renderer.showSessionPicker(
    Array.from({ length: 6 }, (_, i) => ({ sessionId: `s-${i}`, closedAt: "2026-11-09T03:04:00.000Z", preview: `미리보기 ${i} 🧽` })),
  );
  await window.shows("미리보기 5");
  for (const key of [DOWN, DOWN, UP]) {
    window.press(key);
    await sleep(60);
  }
  await note();
  window.press(ESC);
  await note();

  streamAnswer(window, "run-b", 30, "끝-B");
  await window.shows("끝-B");
  await note();

  await openApproval(window, Array.from({ length: 40 }, (_, i) => `/out/p${String(i).padStart(2, "0")}.txt`));
  await note();
  window.renderer.closePermissionChallenge("req-1");
  window.renderer.onToolDone("run-1", "t1", "ok", false);
  window.renderer.onRunEnd("run-1", "completed");
  await window.shows(cliText("ko").repl.permissionAnsweredElsewhere);
  await note();

  window.renderer.stop();
  opened = undefined;
  return seen;
}

describe("T-2375 줄 단위와 전체 다시 쓰기의 화면", () => {
  it("L5 한글·이모지·여러 줄 입력·피커·긴 답·긴 승인 창 뒤의 화면이 같다", async () => {
    const whole = await walk(false);
    const lines = await walk(true);
    expect(lines).toEqual(whole);
  }, 60_000);
});

describe("T-2428 답 뒤의 알림 자리", () => {
  it("W2 표시 단 알림은 답 아래, 표시 없는 알림은 온 자리(답 위)에 한 번씩 남는다", async () => {
    const window = await open();
    window.renderer.onRunStart("run-1");
    window.renderer.showSystemMessage("도중-알림", "warning");
    window.renderer.onChunk("답-앞 ", "답-앞 ");
    window.renderer.showSystemMessage("대체-알림", "warning", undefined, true);
    window.renderer.onChunk("답-끝", "답-앞 답-끝");
    await window.shows("답-끝");
    window.renderer.onRunEnd("run-1", "completed");
    await window.shows("대체-알림");
    const text = window.all();
    for (const once of ["도중-알림", "답-끝", "대체-알림"]) expect(text.split(once)).toHaveLength(2);
    expect(text.indexOf("도중-알림")).toBeLessThan(text.indexOf("답-앞"));
    expect(text.indexOf("답-끝")).toBeLessThan(text.indexOf("대체-알림"));
  });
});
