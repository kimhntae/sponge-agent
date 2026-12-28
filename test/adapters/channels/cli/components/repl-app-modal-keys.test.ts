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

function mountApp(onSkillCommand: (args: string) => void = () => {}) {
  const s = streams();
  const emitter = new EventEmitter<ReplEvents>();
  const onRespondPermission = vi.fn();
  const onSetModel = vi.fn();
  const onSendMessage = vi.fn(() => true);
  const onExit = vi.fn();
  const onSkillDraftAnswer = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage,
      onShellCommand: vi.fn(),
      onRespondPermission,
      onFetchModels: vi.fn(),
      onSetModel,
      onSkillCommand,
      onProjectPick: vi.fn(),
      onAbort: vi.fn(),
      onExit,
      onSkillDraftAnswer,
      slashHandler: new SlashCommandHandler(TEXT.slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    inkOptions(s),
  );
  return { app, emitter, onRespondPermission, onSetModel, onSendMessage, onExit, onSkillDraftAnswer, ...s, press: (keys: string) => s.stdin.write(keys) };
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

describe("ReplApp — 스킬 피커의 Space 배선 (T-2234)", () => {
  const row = (enabled: boolean) => ({ tier: "builtin" as const, name: "weather", enabled });

  it("T-2234 E2 Space 는 off 명령을 보내고, 갱신 이벤트가 온 뒤에 행이 바뀌며 피커는 열린 채다", async () => {
    const onSkill = vi.fn();
    const m = mountApp(onSkill);
    mounted.push(m.app);
    m.emitter.emit("skillsReceived", [row(true)]);
    await vi.waitFor(() => expect(m.written()).toContain("[x] weather"));
    m.press(" ");
    await vi.waitFor(() => expect(onSkill).toHaveBeenCalledExactlyOnceWith("off weather"));
    await sleep(50);
    expect(m.written()).not.toContain("[ ] weather");
    m.emitter.emit("skillSwitched", row(false));
    await vi.waitFor(() => expect(m.written()).toContain("[ ] weather"));
    m.press(" ");
    await vi.waitFor(() => expect(onSkill).toHaveBeenLastCalledWith("on weather"));
  });

  it("T-2234 E2b 프로젝트 고르기 창의 Space 는 스킬 명령을 보내지 않는다", async () => {
    const onSkill = vi.fn();
    const m = mountApp(onSkill);
    mounted.push(m.app);
    m.emitter.emit("projectPrompt", { kind: "pick", mode: "use", title: "고르기", entries: [{ name: "alpha-proj", tier: "active" }] });
    await vi.waitFor(() => expect(m.written()).toContain("alpha-proj"));
    m.press(" ");
    await sleep(100);
    expect(onSkill).not.toHaveBeenCalled();
  });

  it("T-2234 E2c 닫은 피커는 뒤늦은 갱신으로 되살아나지 않는다", async () => {
    const m = mountApp();
    mounted.push(m.app);
    m.emitter.emit("skillsReceived", [row(true)]);
    await vi.waitFor(() => expect(m.written()).toContain("[x] weather"));
    m.press(ESC);
    await sleep(100);
    const at = m.written().length;
    m.emitter.emit("skillSwitched", row(false));
    await sleep(100);
    expect(m.since(at)).not.toContain("weather");
  });
});

describe("ReplApp — 모델을 고르면 저장 결과와 상관없이 피커가 닫힌다 (T-2271)", () => {
  const REFUSED = "refused-by-gateway";
  const refuse = (m: ReturnType<typeof mountApp>) => m.emitter.emit("systemMessage", REFUSED, "warning", undefined);

  /** 대화 줄은 배너 뒤에야 나온다 — 작업 폴더가 와야 배너가 찍힌다. */
  async function mountReady() {
    const m = mountApp();
    mounted.push(m.app);
    m.emitter.emit("workspaceChanged", "/tmp/t2271-ws");
    await vi.waitFor(() => expect(m.written()).toContain("t2271-ws"));
    return m;
  }

  async function openPicker(m: ReturnType<typeof mountApp>, open: () => void = () => m.emitter.emit("modelsReceived", MODELS, true)) {
    const at = m.written().length;
    open();
    await vi.waitFor(() => expect(m.since(at)).toContain("beta-model"));
    await sleep(50);
  }

  async function type(m: ReturnType<typeof mountApp>, text: string) {
    m.press(text);
    await sleep(100);
    m.press(ENTER);
    await sleep(100);
  }

  const mismatch = (m: ReturnType<typeof mountApp>, originalMessage: string) => () =>
    m.emitter.emit("defaultModelMismatchBlocked", { savedProfileId: "p/gone", fallbackProfileId: "p/alpha", profiles: MODELS, originalMessage });

  it("C1 저장이 거부된 뒤 친 /exit 는 입력 줄이 받아 끝나고, 저장을 다시 부르지 않는다", async () => {
    const m = await mountReady();
    await openPicker(m);
    m.press(DOWN);
    await sleep(50);
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSetModel).toHaveBeenCalledTimes(1));
    refuse(m);
    await vi.waitFor(() => expect(m.written()).toContain(REFUSED));
    await sleep(100);
    const at = m.written().length;
    await type(m, "/exit");
    expect(m.since(at)).not.toContain("beta-model");
    expect(m.onSetModel).toHaveBeenCalledExactlyOnceWith("p/beta");
    expect(m.onExit).toHaveBeenCalledTimes(1);
  });

  it.each(["답 없음", "거부"])("C2 강제로 열린 피커도 고르면 닫혀 입력 줄이 키를 받는다 — %s", async (answer) => {
    const m = await mountReady();
    await openPicker(m, mismatch(m, "막힌 글"));
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSetModel).toHaveBeenCalledTimes(1));
    if (answer === "거부") refuse(m);
    await sleep(100);
    const at = m.written().length;
    await type(m, "typed-after");
    expect(m.since(at)).toContain("typed-after");
    expect(m.since(at)).not.toContain("beta-model");
    expect(m.onSetModel).toHaveBeenCalledTimes(1);
  });

  it("C3 거부로 닫혀도 막힌 메시지는 남아, /model 로 다시 골라 저장되면 한 번만 나간다", async () => {
    const m = await mountReady();
    await type(m, "blocked-text");
    expect(m.onSendMessage).toHaveBeenCalledTimes(1);
    await openPicker(m, mismatch(m, "blocked-text"));
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSetModel).toHaveBeenCalledTimes(1));
    refuse(m);
    await sleep(100);
    expect(m.onSendMessage).toHaveBeenCalledTimes(1);
    await openPicker(m);
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSetModel).toHaveBeenCalledTimes(2));
    m.emitter.emit("modelSet", "p/beta", "beta-model");
    await vi.waitFor(() => expect(m.onSendMessage).toHaveBeenCalledTimes(2));
    await sleep(100);
    expect(m.onSendMessage).toHaveBeenCalledTimes(2);
    expect(m.onSendMessage.mock.calls.map((call: unknown[]) => call[0])).toEqual(["blocked-text", "blocked-text"]);
  });

  it("C4 피커가 닫힌 뒤 온 저장 성공은 상태 줄의 모델을 바꾼다", async () => {
    const m = await mountReady();
    await openPicker(m);
    const picked = m.written().length;
    m.press(DOWN);
    await sleep(50);
    m.press(ENTER);
    await vi.waitFor(() => expect(m.onSetModel).toHaveBeenCalledTimes(1));
    await sleep(100);
    // 마지막으로 그린 화면은 피커 제목이 없는 입력 줄이다.
    expect(m.since(picked).lastIndexOf("❯")).toBeGreaterThan(m.since(picked).lastIndexOf(TEXT.modelPicker.title(true)));
    const at = m.written().length;
    m.emitter.emit("modelSet", "p/beta", "beta-model");
    await vi.waitFor(() => expect(m.since(at)).toContain("beta-model"));
    expect(m.since(at)).not.toContain(TEXT.modelPicker.title(true));
    expect(m.onSetModel).toHaveBeenCalledExactlyOnceWith("p/beta");
  });

  it("C5 피커가 닫은 스킬 초안 질문은 모델을 고르면 돌아오고, 그 Enter 가 답이 되지 않는다", async () => {
    const m = await mountReady();
    m.emitter.emit("projectPrompt", { kind: "skill-draft", name: "draft-a", question: { title: "draft-question", lines: [], yes: "예", no: "아니오" } });
    await vi.waitFor(() => expect(m.written()).toContain("draft-question"));
    await openPicker(m);
    const at = m.written().length;
    m.press(ENTER);
    await vi.waitFor(() => expect(m.since(at)).toContain("draft-question"));
    await sleep(100);
    expect(m.onSetModel).toHaveBeenCalledTimes(1);
    expect(m.onSkillDraftAnswer).not.toHaveBeenCalled();
  });

  it("C6 접속 때의 배경 새로고침은 피커를 열지 않는다", async () => {
    const m = await mountReady();
    const at = m.written().length;
    m.emitter.emit("modelsReceived", MODELS, false);
    await sleep(100);
    await type(m, "plain-text");
    expect(m.since(at)).not.toContain(TEXT.modelPicker.title(true));
    expect(m.onSendMessage).toHaveBeenCalledTimes(1);
    expect(m.onSetModel).not.toHaveBeenCalled();
  });
});
