/**
 * T-1173 — run 끝 초안 승인 창. 실제 Ink 로 ReplApp 을 그린다(타이머는 진짜 시간 — 가짜 타이머가 공유 워커에 남지 않게).
 * 같은 ConfirmDialog 라 Enter 0.5초 보호·높이 맞춤이 그대로이고, 기본은 아니요, 답은 onSkillDraftAnswer 로만 간다.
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
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const UP = "\u001B[A";
const ENTER = "\r";
const ESC = "\u001B";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pastGuard = () => sleep(ENTER_GUARD_MS + 100);

const draft = (name: string, lines: readonly string[] = ["본문 줄"]): ProjectPrompt => ({
  kind: "skill-draft",
  name,
  question: { title: `초안 ${name} 승인?`, lines, yes: "예 — 승인", no: "아니요 — 초안으로 둔다", defaultAnswer: false },
});

const pathAsk: PermissionChallengeParams = {
  command: "Allow path?",
  kind: "path",
  paths: [],
  toolName: "read_file",
  scopes: ["once"],
};

function mount(rows = 40) {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 100;
  stdout.rows = rows;
  stdout.isTTY = true;
  let written = "";
  stdout.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const emitter = new EventEmitter<ReplEvents>();
  const onSkillDraftAnswer = vi.fn();
  const onProjectDeleteAnswer = vi.fn();
  const onRespondPermission = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(),
      onShellCommand: vi.fn(),
      onRespondPermission,
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onExit: vi.fn(),
      onSkillDraftAnswer,
      onProjectDeleteAnswer,
      slashHandler: new SlashCommandHandler(cliText("ko").slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  return {
    app,
    emitter,
    onSkillDraftAnswer,
    onProjectDeleteAnswer,
    onRespondPermission,
    written: () => written,
    press: (keys: string) => stdin.write(keys),
  };
}

describe("ReplApp — 초안 승인 창 (T-1173)", () => {
  let current: ReturnType<typeof mount> | null = null;
  afterEach(() => {
    current?.app.unmount();
    current = null;
  });

  it("연 직후 Enter 는 무시되고, 구간 뒤 Enter 는 기본 줄(아니요)로 답한다 — 프로젝트 삭제 답은 불리지 않는다", async () => {
    const m = (current = mount());
    m.emitter.emit("projectPrompt", draft("crawl"));
    await vi.waitFor(() => expect(m.written()).toContain("초안 crawl 승인?"));
    m.press(ENTER);
    await sleep(100);
    expect(m.onSkillDraftAnswer).not.toHaveBeenCalled();
    await pastGuard();
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSkillDraftAnswer).toHaveBeenCalledExactlyOnceWith("crawl", false));
    expect(m.onProjectDeleteAnswer).not.toHaveBeenCalled();
  });

  it("위로 옮겨 Enter 면 예, Esc 는 아니요 — 둘 다 onSkillDraftAnswer 로만 간다", async () => {
    const m = (current = mount());
    m.emitter.emit("projectPrompt", draft("crawl"));
    await vi.waitFor(() => expect(m.written()).toContain("초안 crawl 승인?"));
    await pastGuard();
    m.press(UP);
    await vi.waitFor(() => expect(m.written()).toContain("▶ 예 — 승인"));
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSkillDraftAnswer).toHaveBeenCalledExactlyOnceWith("crawl", true));

    m.emitter.emit("projectPrompt", draft("notes"));
    await vi.waitFor(() => expect(m.written()).toContain("초안 notes 승인?"));
    m.press(ESC);
    await vi.waitFor(() => expect(m.onSkillDraftAnswer).toHaveBeenLastCalledWith("notes", false));
    expect(m.onProjectDeleteAnswer).not.toHaveBeenCalled();
  });

  it("긴 본문은 터미널 높이에 맞춰 잘린다", async () => {
    const m = (current = mount(20));
    const lines = Array.from({ length: 80 }, (_, i) => `줄-${i + 1}-끝`);
    m.emitter.emit("projectPrompt", draft("crawl", lines));
    await vi.waitFor(() => expect(m.written()).toContain("초안 crawl 승인?"));
    await sleep(50);
    expect(m.written()).toContain("줄-1-끝");
    expect(m.written()).not.toContain("줄-80-끝");
  });

  it("초안 창이 떠 있는 동안 권한 질문이 오면 권한 창이 그려지고 키를 받는다 — 닫히면 초안 창이 돌아온다", async () => {
    const m = (current = mount());
    m.emitter.emit("projectPrompt", draft("crawl"));
    await vi.waitFor(() => expect(m.written()).toContain("초안 crawl 승인?"));
    m.emitter.emit("runStart", "run-2");
    m.emitter.emit("permissionChallenge", "req-1", pathAsk);
    await vi.waitFor(() => expect(m.written()).toContain(cliText("ko").confirm.runTitle));
    await pastGuard();
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onRespondPermission).toHaveBeenCalledTimes(1));
    expect(m.onSkillDraftAnswer).not.toHaveBeenCalled();
    const before = m.written().length;
    await vi.waitFor(() => expect(m.written().slice(before)).toContain("초안 crawl 승인?"));
  });
});
