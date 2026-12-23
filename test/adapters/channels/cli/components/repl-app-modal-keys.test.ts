/**
 * 키를 쥐는 창은 하나다 (T-1212) — run 20261112_cli-conversation-state §5 C13~C20.
 * 피커가 열린 채 승인 요청이 오면 피커는 닫히고 승인 창만 남아, 피커를 위한 Enter·Esc 가 승인에 닿지 않는다.
 * 창 컴포넌트는 `isActive` 가 false 면 키를 받지 않는다(Ink 는 마운트된 모든 useInput 에 키를 보낸다).
 * 실제 Ink 로 그리고 타이머는 진짜 시간으로 기다린다(가짜 타이머가 공유 워커에 남는 것을 피한다).
 */
import React from "react";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render as inkRender } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplApp } from "../../../../../src/adapters/channels/cli/components/ReplApp.js";
import { ConfirmDialog, ENTER_GUARD_MS } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { ModelPicker } from "../../../../../src/adapters/channels/cli/components/ModelPicker.js";
import { SkillPicker } from "../../../../../src/adapters/channels/cli/components/SkillPicker.js";
import { SessionPicker } from "../../../../../src/adapters/channels/cli/components/SessionPicker.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { SlashCommandHandler } from "../../../../../src/adapters/channels/cli/slash-handler.js";
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const TEXT = cliText("ko");
const ENTER = "\r";
const ESC = "\u001B";
const DOWN = "\u001B[B";

const MODELS: ModelProfileEntry[] = [
  { profileId: "p/alpha", provider: "p", model: "alpha-model", isDefault: true },
  { profileId: "p/beta", provider: "p", model: "beta-model", isDefault: false },
];

const challenge = (name: string): PermissionChallengeParams => ({
  command: "Roll back?",
  kind: "rollback",
  toolName: "rollback",
  scopes: ["once"],
  rollback: { project: name, file: "memory.md", sources: ["web_fetch"], lines: ["a"], changedSince: false },
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pastGuard = () => sleep(ENTER_GUARD_MS + 100);

function streams() {
  const noop = (): void => {};
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 100;
  stdout.rows = 40;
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
  return { stdout, stdin, written: () => written, since: (at: number) => written.slice(at) };
}

const inkOptions = (s: ReturnType<typeof streams>) =>
  ({ stdout: s.stdout as never, stdin: s.stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true });

function mountApp() {
  const s = streams();
  const emitter = new EventEmitter<ReplEvents>();
  const onRespondPermission = vi.fn();
  const onSetModel = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: vi.fn(),
      onShellCommand: vi.fn(),
      onRespondPermission,
      onFetchModels: vi.fn(),
      onSetModel,
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(TEXT.slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    inkOptions(s),
  );
  return { app, emitter, onRespondPermission, onSetModel, ...s, press: (keys: string) => s.stdin.write(keys) };
}

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const m of mounted.splice(0)) m.unmount();
});

describe("창 컴포넌트 — isActive 가 false 면 키를 받지 않는다 (C13~C16)", () => {
  async function pressInto(element: React.ReactElement, keys: string[]): Promise<void> {
    const s = streams();
    const app = inkRender(element, inkOptions(s));
    mounted.push(app);
    await sleep(50);
    for (const key of keys) {
      s.stdin.write(key);
      await sleep(30);
    }
    await sleep(50);
  }

  it.each([false, true, undefined])("C13·C15·C16 ModelPicker isActive=%s — false 면 Enter·Esc 무반응, 생략·true 면 받는다", async (isActive) => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    await pressInto(
      React.createElement(ModelPicker, { models: MODELS, onSelect, onCancel, text: TEXT.modelPicker, ...(isActive === undefined ? {} : { isActive }) }),
      [ENTER, ESC],
    );
    expect(onSelect).toHaveBeenCalledTimes(isActive === false ? 0 : 1);
    expect(onCancel).toHaveBeenCalledTimes(isActive === false ? 0 : 1);
  });

  it.each([false, true])("C14 SkillPicker·SessionPicker isActive=%s", async (isActive) => {
    const onSkill = vi.fn();
    const onSession = vi.fn();
    await pressInto(
      React.createElement(SkillPicker, { skills: [{ name: "deploy", tier: "active" }], onSelect: onSkill, onCancel: vi.fn(), text: TEXT.skillPicker, isActive }),
      [ENTER],
    );
    await pressInto(
      React.createElement(SessionPicker, {
        sessions: [{ sessionId: "s-a", closedAt: "2026-10-19T00:00:00.000Z", preview: "첫 줄" }],
        onSelect: onSession, onCancel: vi.fn(), text: TEXT.sessionPicker, isActive,
      }),
      [ENTER],
    );
    expect(onSkill).toHaveBeenCalledTimes(isActive ? 1 : 0);
    expect(onSession).toHaveBeenCalledTimes(isActive ? 1 : 0);
  });

  it.each([false, true])("C14 ConfirmDialog(승인·질문) isActive=%s — Esc 가 거부·아니오가 되는지", async (isActive) => {
    const onSelect = vi.fn();
    const onAnswer = vi.fn();
    await pressInto(React.createElement(ConfirmDialog, { challenge: challenge("x"), onSelect, text: TEXT.confirm, isActive }), [ESC]);
    await pressInto(
      React.createElement(ConfirmDialog, { question: { title: "q", lines: [], yes: "예", no: "아니오" }, onAnswer, text: TEXT.confirm, isActive }),
      [ESC],
    );
    expect(onSelect).toHaveBeenCalledTimes(isActive ? 1 : 0);
    expect(onAnswer).toHaveBeenCalledTimes(isActive ? 1 : 0);
  });
});

describe("ReplApp — 창은 하나만 그려지고 그 창만 키를 받는다 (C17~C20)", () => {
  it("C17·C20 모델 피커가 열린 채 승인 요청이 오면 피커가 사라지고, Enter·↓ 는 승인 창에만 간다", async () => {
    const m = mountApp();
    mounted.push(m.app);
    m.emitter.emit("modelsReceived", MODELS, true);
    await vi.waitFor(() => expect(m.written()).toContain("beta-model"));
    m.emitter.emit("runStart", "run-1");
    const at = m.written().length;
    m.emitter.emit("permissionChallenge", "req-1", challenge("first-skill"));
    await vi.waitFor(() => expect(m.since(at)).toContain("first-skill"));
    // 피커의 목록은 승인 창이 뜬 뒤의 화면에 다시 그려지지 않는다.
    await sleep(100);
    const lastFrame = m.since(at);
    expect(lastFrame.lastIndexOf("beta-model")).toBeLessThan(lastFrame.lastIndexOf("first-skill"));
    m.press(DOWN);
    await vi.waitFor(() => expect(m.written()).toContain(`▶ ${TEXT.confirm.rollbackDeny}`));
    await pastGuard();
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onRespondPermission).toHaveBeenCalledExactlyOnceWith("req-1", "deny"));
    // 닫힌 피커는 같은 Enter 로 모델을 고르지 않았다.
    expect(m.onSetModel).not.toHaveBeenCalled();
  });

  it("C18 피커가 열린 채 Esc 는 피커만 닫고, 승인 창이 없으니 거부도 없다", async () => {
    const m = mountApp();
    mounted.push(m.app);
    m.emitter.emit("modelsReceived", MODELS, true);
    await vi.waitFor(() => expect(m.written()).toContain("beta-model"));
    m.press(ESC);
    await sleep(100);
    expect(m.onRespondPermission).not.toHaveBeenCalled();
    expect(m.onSetModel).not.toHaveBeenCalled();
  });

  it("(옛 TC-CHAT-46) 피커가 열린 채 다른 창이 대화를 비우면 피커가 닫히고, 이어 친 글자가 입력 줄에 보인다", async () => {
    const m = mountApp();
    mounted.push(m.app);
    m.emitter.emit("skillsReceived", [{ name: "picker-skill", tier: "active" }]);
    await vi.waitFor(() => expect(m.written()).toContain("picker-skill"));
    // 피커가 키를 쥔 동안에는 글자가 입력 줄로 가지 않는다(대조).
    m.press("zq");
    await sleep(100);
    expect(m.written()).not.toContain("zq");
    m.emitter.emit("sessionCleared", "elsewhere", { bypassOn: false });
    await sleep(100);
    const at = m.written().length;
    m.press("typed-after");
    await vi.waitFor(() => expect(m.since(at)).toContain("typed-after"));
    expect(m.since(at)).not.toContain("picker-skill");
  });

  it("C19 승인 창이 열린 동안 스킬 피커 목록이 와도 그려지지 않는다", async () => {
    const m = mountApp();
    mounted.push(m.app);
    m.emitter.emit("runStart", "run-1");
    m.emitter.emit("permissionChallenge", "req-1", challenge("first-skill"));
    await vi.waitFor(() => expect(m.written()).toContain("first-skill"));
    const at = m.written().length;
    m.emitter.emit("skillsReceived", [{ name: "never-drawn-skill", tier: "active" }]);
    await sleep(150);
    expect(m.since(at)).not.toContain("never-drawn-skill");
    await pastGuard();
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onRespondPermission).toHaveBeenCalledExactlyOnceWith("req-1", "once"));
  });
});
