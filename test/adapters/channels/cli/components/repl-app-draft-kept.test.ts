/**
 * T-2412 — 창이 입력 줄 자리를 대신했다가 닫혀도 쓰던 글·커서·입력 기록이 남고, 이미 쓴 채움은 되살아나지 않는다.
 * T-2440 — 창이 막 그려진 순간의 키도 숨은 입력 줄에 들어가지 않는다.
 *
 * 실제 Ink 로 그리고 stdin 으로 키를 넣는다. 타이머는 진짜 시간이다.
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import { ENTER_GUARD_MS } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import type { ProjectPrompt } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { shownLine, type Outgoing } from "../../../../../src/adapters/channels/cli/outgoing.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

const TEXT = cliText("ko");
const COLUMNS = 80;
const ENTER = "\r";
const ESC = "\u001b";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const BACKSPACE = "\u007f";
const KILL_TO_START = "\u0015";
const SHIFT_ENTER = "\u001b[13;2u";
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
/** 화면 전체 지우기 — 앱이 쓰는 것과 Ink 가 쓰는 것. */
const FULL_CLEARS = ["\u001b[2J", "\u001b[1;1H\u001b[J"];
const STATUS = "claude-x · tokens";
const RULE = /^─{20,}$/;
const NO_LABEL = "아니오-행";
/** 고치기 전 코드에서 잰 값. */
const ROWS_FROM_LAST_OPTION_TO_STATUS = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pastGuard = () => sleep(ENTER_GUARD_MS + 100);

const ask = (name: string, lines = 1): PermissionChallengeParams => ({
  command: "Roll back?",
  kind: "rollback",
  toolName: "rollback",
  scopes: ["once"],
  rollback: { project: name, file: "memory.md", sources: ["web_fetch"], lines: Array.from({ length: lines }, (_, i) => `r${i}`), changedSince: false },
});
const question = (title: string) => ({ title, lines: ["본문"], yes: "예-행", no: NO_LABEL, defaultAnswer: false });
const skillDraft: ProjectPrompt = { kind: "skill-draft", name: "crawl", question: question("초안 승인?") };
const deleteAsk: ProjectPrompt = { kind: "confirm", name: "old", question: question("프로젝트 삭제?") };

function mount(rows: number) {
  const noop = (): void => {};
  const stdout = new PassThrough();
  Object.assign(stdout, { columns: COLUMNS, rows, isTTY: true });
  const screen = new TerminalScreen(rows, COLUMNS);
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
    screen.write(chunk.toString());
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const draw = stdout.write.bind(stdout) as (...args: unknown[]) => boolean;
  let onDrawn: (() => void) | null = null;
  stdout.write = ((...args: unknown[]) => {
    const flushed = draw(...args);
    onDrawn?.();
    return flushed;
  }) as typeof stdout.write;
  const emitter = new EventEmitter<ReplEvents>();
  const sent: string[] = [];
  const onRespondPermission = vi.fn();
  const onSkillDraftAnswer = vi.fn();
  const onProjectDeleteAnswer = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: (message: Outgoing) => {
        sent.push(shownLine(message));
        return true;
      },
      onShellCommand: noop,
      onRespondPermission,
      onFetchModels: noop,
      onSetModel: noop,
      onAbort: noop,
      onExit: noop,
      onSkillDraftAnswer,
      onProjectDeleteAnswer,
      slashHandler: new SlashCommandHandler(TEXT.slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  emitter.emit("workspaceChanged", "/work");
  const shows = (part: string): boolean => screen.screen().some((row) => row.includes(part));
  const type = async (...chunks: string[]): Promise<void> => {
    for (const chunk of chunks) {
      stdin.write(chunk);
      await sleep(60);
    }
  };
  const seen = async (part: string): Promise<void> => {
    await vi.waitFor(() => expect(shows(part)).toBe(true));
    await sleep(60);
  };
  const gone = async (part: string): Promise<void> => {
    await vi.waitFor(() => expect(shows(part)).toBe(false));
    await sleep(60);
  };
  let asked = 0;
  /** `title` 이 처음 그려진 바로 그 쓰기 안에서 `keys` 를 넣는다 — Ink 가 숨은 입력 줄의 구독을 떼기 전이다. */
  const pressAsDrawn = (title: string, keys: string): { pressed: boolean } => {
    const state = { pressed: false };
    onDrawn = () => {
      if (!shows(title)) return;
      onDrawn = null;
      state.pressed = true;
      stdin.write(keys);
      stdin.emit("readable");
    };
    return state;
  };
  return {
    pressAsDrawn,
    app, emitter, sent, screen, shows, type, seen, gone, onRespondPermission, onSkillDraftAnswer, onProjectDeleteAnswer,
    rules: (): number => screen.screen().filter((row) => RULE.test(row)).length,
    clears: (): number => FULL_CLEARS.reduce((sum, clear) => sum + written.split(clear).length - 1, 0),
    /** 두 줄긋기 사이 — 입력 줄이 그린 행(끝 공백 제거). */
    draft: (): string[] => {
      const all = screen.screen();
      const at = all.flatMap((row, i) => (RULE.test(row) ? [i] : []));
      return all.slice(at.at(-2)! + 1, at.at(-1)).map((row) => row.trimEnd());
    },
    /** 권한 승인 창을 띄우고, 답 없이 닫는다. */
    approvalPasses: async (): Promise<void> => {
      const id = `req-${++asked}`;
      emitter.emit("permissionChallenge", id, ask(`target-${asked}`));
      await seen(`target-${asked}`);
      emitter.emit("permissionSettled", id, undefined);
      await gone(`target-${asked}`);
    },
  };
}

type Mounted = ReturnType<typeof mount>;

describe("ReplApp — 창이 떴다 닫혀도 입력 줄이 그대로다 (T-2412)", () => {
  let current: Mounted | null = null;
  const start = async (rows = 40): Promise<Mounted> => {
    current = mount(rows);
    await sleep(120);
    return current;
  };
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("T-2412 C1 권한 승인 창에 답하거나 답하기 전에 창이 닫혀도 쓰던 글이 남는다", async () => {
    const m = await start();
    await m.type("half written");
    m.emitter.emit("permissionChallenge", "req-a", ask("answered"));
    await m.seen("answered");
    await pastGuard();
    await m.type(ENTER);
    expect(m.onRespondPermission).toHaveBeenCalledExactlyOnceWith("req-a", "once");
    await m.gone("answered");
    expect(m.draft()).toEqual(["❯ half written"]);

    await m.approvalPasses();
    expect(m.draft()).toEqual(["❯ half written"]);
    expect(m.sent).toEqual([]);
  });

  it("T-2412 C2 스킬 초안 승인 창에 답한 뒤 쓰던 글이 남는다", async () => {
    const m = await start();
    await m.type("half written");
    m.emitter.emit("projectPrompt", skillDraft);
    await m.seen("초안 승인?");
    await pastGuard();
    await m.type(ENTER);
    expect(m.onSkillDraftAnswer).toHaveBeenCalledExactlyOnceWith("crawl", false);
    expect(m.draft()).toEqual(["❯ half written"]);
  });

  it("T-2412 C3 프로젝트 삭제 확인 창을 Esc 로 닫은 뒤 쓰던 글이 남는다", async () => {
    const m = await start();
    await m.type("half written");
    m.emitter.emit("projectPrompt", deleteAsk);
    await m.seen("프로젝트 삭제?");
    await m.type(ESC);
    await m.gone("프로젝트 삭제?");
    expect(m.onProjectDeleteAnswer).toHaveBeenCalledExactlyOnceWith("old", false);
    expect(m.draft()).toEqual(["❯ half written"]);
  });

  it("T-2412 C4 커서 자리도 남는다", async () => {
    const m = await start();
    await m.type("abcd", LEFT, LEFT);
    await m.approvalPasses();
    await m.type("X", ENTER);
    expect(m.sent).toEqual(["abXcd"]);
  });

  it("T-2412 C5 ↑ 로 부르는 입력 기록이 남는다", async () => {
    const m = await start();
    await m.type("first", ENTER, "second", ENTER);
    await m.approvalPasses();
    await m.type(UP);
    expect(m.draft()).toEqual(["❯ second"]);
    await m.type(UP);
    expect(m.draft()).toEqual(["❯ first"]);
  });

  it("T-2412 C6 스킬 피커가 채운 글은 보낸 뒤 창이 닫혀도 되살아나지 않고, 새로 쓴 글을 덮지 않는다", async () => {
    const m = await start();
    m.emitter.emit("skillsReceived", [{ name: "crawl", tier: "active" }]);
    await m.seen("crawl");
    await m.type(ENTER);
    expect(m.draft()).toEqual(["❯ /crawl"]);
    await m.type("the site", ENTER);
    expect(m.sent).toEqual(["/crawl the site"]);
    await m.approvalPasses();
    expect(m.draft()).toEqual(["❯"]);
    await m.type("new text");
    await m.approvalPasses();
    expect(m.draft()).toEqual(["❯ new text"]);
  });

  it("T-2412 C7 오타를 바로잡아 채운 명령은 실행한 뒤 창이 닫혀도 되살아나지 않는다", async () => {
    const m = await start();
    // 스킬 목록을 받기 전에는 오타를 판정하지 않는다.
    m.emitter.emit("skillCatalog", []);
    await m.type("/hepl", ENTER);
    expect(m.draft()[0]).toBe("❯ /help");
    await m.type(ENTER);
    expect(m.draft()).toEqual(["❯"]);
    await m.approvalPasses();
    expect(m.draft()).toEqual(["❯"]);
  });

  it("T-2412 C8 초안 창 위에 권한 창이 이어 떠도, 모두 닫힌 뒤 쓰던 글이 남는다", async () => {
    const m = await start();
    await m.type("half written");
    m.emitter.emit("projectPrompt", skillDraft);
    await m.seen("초안 승인?");
    m.emitter.emit("permissionChallenge", "req-a", ask("on-top"));
    await m.seen("on-top");
    await pastGuard();
    await m.type(ENTER);
    expect(m.onRespondPermission).toHaveBeenCalledExactlyOnceWith("req-a", "once");
    await m.seen("초안 승인?");
    expect(m.shows("half written")).toBe(false);
    expect(m.rules()).toBe(0);
    await m.type(ESC);
    await m.gone("초안 승인?");
    expect(m.draft()).toEqual(["❯ half written"]);
  });

  it.each([
    ["권한 승인", "nine"],
    ["스킬 초안", "초안 승인?"],
    ["프로젝트 삭제", "프로젝트 삭제?"],
  ])("T-2412 C9 %s 창이 떠 있는 동안 입력 줄은 보이지 않고, 닫히면 자동완성 목록까지 돌아온다", async (which, title) => {
    const m = await start();
    // 글 중간의 `/` 에는 스킬 후보만 뜬다.
    m.emitter.emit("skillCatalog", [{ name: "crawl" }]);
    await m.type("alpha", SHIFT_ENTER, "beta", SHIFT_ENTER, "/cra");
    expect(m.screen.screen().some((row) => /^\s*❯ \/crawl/.test(row))).toBe(true);
    const before = m.screen.screen();
    expect(m.draft()).toEqual(["❯ alpha", "  beta", "  /cra"]);
    if (which === "권한 승인") m.emitter.emit("permissionChallenge", "req-a", ask("nine"));
    else m.emitter.emit("projectPrompt", which === "스킬 초안" ? skillDraft : deleteAsk);
    await m.seen(title);
    expect(m.shows("alpha") || m.shows("beta")).toBe(false);
    expect(m.shows("/cra")).toBe(false);
    expect(m.rules()).toBe(0);
    await m.type(ESC);
    await m.gone(title);
    expect(m.draft()).toEqual(["❯ alpha", "  beta", "  /cra"]);
    expect(m.screen.screen().filter((row) => row !== "")).toEqual(before.filter((row) => row !== ""));
  });

  it("T-2412 C10 가려진 입력 줄은 행을 차지하지 않는다", async () => {
    const drawn: string[][] = [];
    for (const text of ["", Array.from({ length: 20 }, (_, i) => `D${i}`).join("\n")]) {
      const m = await start();
      if (text !== "") await m.type(`${PASTE_START}${text}${PASTE_END}`);
      m.emitter.emit("projectPrompt", skillDraft);
      await m.seen("초안 승인?");
      // 끝의 빈 행은 앞서 더 컸던 화면이 남긴 것이다.
      const rows = m.screen.screen().slice(0, m.screen.screen().findLastIndex((row) => row !== "") + 1);
      drawn.push(rows.slice(rows.findIndex((row) => row.includes("초안 승인?"))));
      m.app.unmount();
    }
    expect(drawn[1]).toEqual(drawn[0]);
    const option = drawn[0]!.findIndex((row) => row.includes(NO_LABEL));
    const status = drawn[0]!.findIndex((row) => row.includes(STATUS));
    expect(status - option).toBe(ROWS_FROM_LAST_OPTION_TO_STATUS);
  });

  it("T-2412 C11 낮은 창에서 긴 글을 쓰던 중 승인 창이 떠도 화면 전체를 지우지 않고, 닫히면 커서가 든 줄이 보인다", async () => {
    const m = await start(20);
    await m.type(`${PASTE_START}${Array.from({ length: 20 }, (_, i) => `D${String(i).padStart(2, "0")}`).join("\n")}${PASTE_END}`);
    m.emitter.emit("runStart", "run-1");
    await sleep(100);
    m.emitter.emit("permissionChallenge", "req-a", ask("tall", 60));
    await m.seen(TEXT.confirm.rollbackDeny);
    const before = m.clears();
    await sleep(1200);
    expect(m.clears() - before).toBe(0);
    expect(m.shows(TEXT.confirm.rollbackDeny)).toBe(true);
    m.emitter.emit("permissionSettled", "req-a", undefined);
    await m.gone(TEXT.confirm.rollbackDeny);
    expect(m.draft().at(-1)).toBe("  D19");
  });

  it("T-2412 C12 창에 친 키와 붙여넣기는 쓰던 글에 들어가지 않는다", async () => {
    const m = await start();
    await m.type("keep", LEFT);
    m.emitter.emit("projectPrompt", skillDraft);
    await m.seen("초안 승인?");
    await m.type("zz", BACKSPACE, KILL_TO_START, LEFT, RIGHT, UP, DOWN, `${PASTE_START}PASTED${PASTE_END}`);
    expect(m.sent).toEqual([]);
    await m.type(ESC);
    await m.gone("초안 승인?");
    await m.type("X", ENTER);
    expect(m.sent).toEqual(["keeXp"]);
  });

  it("T-2412 C13 붙여넣는 도중 창이 떴다 닫혀도 입력이 멎지 않는다", async () => {
    const m = await start();
    await m.type("ab", `${PASTE_START}cd`);
    m.emitter.emit("permissionChallenge", "req-a", ask("mid-paste"));
    await m.seen("mid-paste");
    await m.type(`ef${PASTE_END}`);
    m.emitter.emit("permissionSettled", "req-a", undefined);
    await m.gone("mid-paste");
    await m.type("z", ENTER);
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]).toMatch(/^ab.*z$/);
    expect(m.sent[0]).not.toContain("ef");
    expect(m.draft()).toEqual(["❯"]);
  });

  it.each([
    ["권한 승인", "just-drawn"],
    ["스킬 초안", "초안 승인?"],
    ["프로젝트 삭제", "프로젝트 삭제?"],
  ])("T-2440 C14 %s 창이 막 그려진 순간 친 글자는 쓰던 글에 들어가지 않는다", async (which, title) => {
    const m = await start();
    await m.type("keep", LEFT);
    const early = m.pressAsDrawn(title, "zz");
    if (which === "권한 승인") m.emitter.emit("permissionChallenge", "req-a", ask(title));
    else m.emitter.emit("projectPrompt", which === "스킬 초안" ? skillDraft : deleteAsk);
    await m.seen(title);
    expect(early.pressed).toBe(true);
    if (which === "권한 승인") m.emitter.emit("permissionSettled", "req-a", undefined);
    else await m.type(ESC);
    await m.gone(title);
    expect(m.draft()).toEqual(["❯ keep"]);
    await m.type("X", ENTER);
    expect(m.sent).toEqual(["keeXp"]);
  });

  it("T-2440 C15 창이 막 그려진 순간의 붙여넣기는 들어가지 않고, 닫힌 뒤의 붙여넣기는 들어간다", async () => {
    const m = await start();
    await m.type("keep", LEFT);
    const early = m.pressAsDrawn("초안 승인?", `${PASTE_START}PASTED${PASTE_END}`);
    m.emitter.emit("projectPrompt", skillDraft);
    await m.seen("초안 승인?");
    expect(early.pressed).toBe(true);
    await m.type(ESC);
    await m.gone("초안 승인?");
    expect(m.draft()).toEqual(["❯ keep"]);
    await m.type(`${PASTE_START}Q${PASTE_END}`, ENTER);
    expect(m.sent).toEqual(["keeQp"]);
  });

  it.each([
    ["Backspace", BACKSPACE],
    ["Ctrl+U", KILL_TO_START],
    ["Enter", ENTER],
    ["↑", UP],
  ])("T-2440 C16 창이 막 그려진 순간의 %s 는 쓰던 글·커서를 바꾸지 않고 아무것도 보내지 않는다", async (_name, key) => {
    const m = await start();
    await m.type("old", ENTER, "keep", LEFT);
    const early = m.pressAsDrawn("초안 승인?", key);
    m.emitter.emit("projectPrompt", skillDraft);
    await m.seen("초안 승인?");
    expect(early.pressed).toBe(true);
    expect(m.onSkillDraftAnswer).not.toHaveBeenCalled();
    await m.type(ESC);
    await m.gone("초안 승인?");
    expect(m.sent).toEqual(["old"]);
    expect(m.draft()).toEqual(["❯ keep"]);
    await m.type("X", ENTER);
    expect(m.sent).toEqual(["old", "keeXp"]);
  });
});
