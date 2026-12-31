/**
 * 보내는 메시지에 실리는 모델을 실제 화면으로 본다 (T-2419) — run 20261229_cli-default-model-unsent §5 A1~A6.
 * 화면에 보이는 기본 모델은 고른 것이 아니다. "모델 인자"는 `onSendMessage` 의 두 번째 인자다. 타이머는 진짜 시간이다.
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
import type { ModelProfileEntry } from "../../../../../src/contracts/gateway/payloads.js";
import { TerminalScreen } from "../../../../helpers/terminal-screen.js";

const TEXT = cliText("ko");
const ROWS = 50;
const COLUMNS = 120;
const MODELS: ModelProfileEntry[] = [
  { profileId: "p/alpha", provider: "p", model: "alpha-model", isDefault: true },
  { profileId: "p/beta", provider: "p", model: "beta-model", isDefault: false },
];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const app of mounted.splice(0)) app.unmount();
});

async function mount() {
  const noop = (): void => {};
  const stdout = Object.assign(new PassThrough(), { columns: COLUMNS, rows: ROWS, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const terminal = new TerminalScreen(ROWS, COLUMNS);
  stdout.on("data", (chunk: Buffer) => terminal.write(chunk.toString()));
  const emitter = new EventEmitter<ReplEvents>();
  const onSendMessage = vi.fn((_text: string, _model?: string, ..._rest: unknown[]) => true);
  const onCompact = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: onSendMessage as never,
      onShellCommand: vi.fn(),
      onRespondPermission: vi.fn(),
      onFetchModels: vi.fn(),
      onSetModel: vi.fn(),
      onAbort: vi.fn(),
      onCompact,
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(TEXT.slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  mounted.push(app);
  const screen = () => terminal.all().join("\n");
  emitter.emit("workspaceChanged", "/tmp/t2419-ws");
  await vi.waitFor(() => expect(screen()).toContain("t2419-ws"));

  const enter = async (text: string) => {
    stdin.write(text);
    await sleep(100);
    stdin.write("\r");
    await sleep(100);
  };
  const sent = () => onSendMessage.mock.calls.map(([text, model]) => [text, model]);
  return {
    emitter,
    onCompact,
    screen,
    enter,
    sent,
    /** Types a message and waits until it went out. */
    send: async (text: string) => {
      const before = onSendMessage.mock.calls.length;
      await enter(text);
      await vi.waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(before + 1));
    },
    pick: async (profileId: string, model: string) => {
      emitter.emit("modelSet", profileId, model);
      await sleep(100);
    },
  };
}

describe("ReplApp — 사용자가 고른 모델만 메시지에 싣는다 (T-2419)", () => {
  it("A1 고른 적이 없으면 모델 목록이 오기 전에도 온 뒤에도 싣지 않고, 화면에는 기본 모델이 보인다", async () => {
    const m = await mount();
    expect(m.screen()).toContain("claude-x");
    await m.send("첫째");
    m.emitter.emit("modelsReceived", MODELS, false);
    await sleep(50);
    await m.send("둘째");
    expect(m.sent()).toEqual([["첫째", undefined], ["둘째", undefined]]);
  });

  it("A2 실행 중 보낸 메시지도 고르기 전에는 싣지 않고 고른 뒤에는 싣는다", async () => {
    const m = await mount();
    m.emitter.emit("runStart", "r1");
    await sleep(50);
    await m.send("첫째");
    await m.pick("p/beta", "beta-model");
    await m.send("둘째");
    expect(m.sent()).toEqual([["첫째", undefined], ["둘째", "p/beta"]]);
  });

  it.each([["고른 적 없음", undefined], ["고른 뒤", "p/beta"]] as const)("A3 압축이 끝나 풀린 메시지도 같다 (%s)", async (_name, picked) => {
    const m = await mount();
    if (picked !== undefined) await m.pick(picked, "beta-model");
    await m.enter("/compact");
    await vi.waitFor(() => expect(m.onCompact).toHaveBeenCalledTimes(1));
    await m.enter("첫째");
    await m.enter("둘째");
    expect(m.sent()).toEqual([]);
    m.emitter.emit("compacted", "요약");
    await vi.waitFor(() => expect(m.sent()).toEqual([["첫째", picked], ["둘째", picked]]));
  });

  it("A4 막힌 메시지는 모델 없이 나갔다가 고른 모델로 다시 나간다", async () => {
    const m = await mount();
    await m.send("첫째");
    m.emitter.emit("defaultModelMismatchBlocked", { savedProfileId: "p/gone", fallbackProfileId: "p/alpha", profiles: MODELS, originalMessage: "첫째" });
    await sleep(50);
    await m.pick("p/alpha", "alpha-model");
    await vi.waitFor(() => expect(m.sent()).toEqual([["첫째", undefined], ["첫째", "p/alpha"]]));
  });

  it("A5 고른 모델은 대화를 바꾼 뒤에도 실린다", async () => {
    const m = await mount();
    await m.pick("p/beta", "beta-model");
    m.emitter.emit("sessionCleared", "switch");
    await sleep(100);
    await m.send("첫째");
    expect(m.sent()).toEqual([["첫째", "p/beta"]]);
  });

  it("A6 기본 모델을 일부러 고르면 싣는다 — 고르지 않은 새 창은 싣지 않는다", async () => {
    const chosen = await mount();
    await chosen.pick("claude-x", "claude-x");
    await chosen.send("첫째");
    expect(chosen.sent()).toEqual([["첫째", "claude-x"]]);
    const fresh = await mount();
    await fresh.send("첫째");
    expect(fresh.sent()).toEqual([["첫째", undefined]]);
  });
});
