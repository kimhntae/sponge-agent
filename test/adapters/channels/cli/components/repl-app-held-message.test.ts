/**
 * 막힌 메시지가 새 메시지로 바뀌는 흐름을 실제 화면으로 본다 (T-2277) — run 20261225_held-message-replaced-notice §5 A1·A2.
 * 알림 횟수는 쓴 바이트가 아니라 마지막 화면에서 센다(Ink 가 같은 줄을 다시 그린다). 타이머는 진짜 시간이다.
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
const REFUSED = "refused-by-gateway";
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
  const onSendMessage = vi.fn((_text: string, ..._rest: unknown[]) => true);
  const onSetModel = vi.fn();
  const app = inkRender(
    React.createElement(ReplApp, {
      emitter,
      onSendMessage: onSendMessage as never,
      onShellCommand: vi.fn(),
      onRespondPermission: vi.fn(),
      onFetchModels: vi.fn(),
      onSetModel,
      onAbort: vi.fn(),
      onExit: vi.fn(),
      slashHandler: new SlashCommandHandler(TEXT.slash),
      model: "claude-x",
      version: "0.1.0",
      locale: "ko",
    }),
    { stdout: stdout as never, stdin: stdin as never, exitOnCtrlC: false, patchConsole: false, interactive: true },
  );
  mounted.push(app);
  const lines = () => terminal.all();
  const shows = (text: string) => vi.waitFor(() => expect(lines().join("\n")).toContain(text));
  emitter.emit("workspaceChanged", "/tmp/t2277-ws");
  await shows("t2277-ws");

  const pickerShown = async () => {
    await shows("beta-model");
    await sleep(50);
  };
  return {
    emitter,
    count: (text: string) => lines().filter((line) => line.includes(text)).length,
    sent: () => onSendMessage.mock.calls.map((call) => call[0]),
    /** Types a message, sends it, and has the gateway block it. */
    sendBlocked: async (text: string) => {
      const before = onSendMessage.mock.calls.length;
      stdin.write(text);
      await sleep(100);
      stdin.write("\r");
      await vi.waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(before + 1));
      emitter.emit("defaultModelMismatchBlocked", { savedProfileId: "p/gone", fallbackProfileId: "p/alpha", profiles: MODELS, originalMessage: text });
      await pickerShown();
    },
    openPicker: async () => {
      emitter.emit("modelsReceived", MODELS, true);
      await pickerShown();
    },
    pick: async (answer: "refused" | "saved") => {
      const before = onSetModel.mock.calls.length;
      stdin.write("\r");
      await vi.waitFor(() => expect(onSetModel).toHaveBeenCalledTimes(before + 1));
      if (answer === "refused") {
        emitter.emit("systemMessage", REFUSED, "warning", undefined);
        await shows(REFUSED);
      } else {
        emitter.emit("modelSet", "p/alpha", "alpha-model");
      }
      await sleep(100);
    },
  };
}

describe("ReplApp — 막힌 메시지가 새 메시지로 바뀌는 흐름 (T-2277)", () => {
  it("A1 저장이 거부된 뒤 새 메시지도 막히면 앞 메시지를 보내지 않았다고 한 번 알리고, 새 메시지만 다시 보낸다", async () => {
    const m = await mount();
    await m.sendBlocked("첫째");
    await m.pick("refused");
    expect(m.count(TEXT.repl.heldMessageReplaced)).toBe(0);
    await m.sendBlocked("둘째");
    await m.pick("saved");
    await vi.waitFor(() => expect(m.sent()).toEqual(["첫째", "둘째", "둘째"]));
    expect(m.count(TEXT.repl.heldMessageReplaced)).toBe(1);
    expect(m.count("첫째")).toBe(1);
  });

  it("A2 새 메시지 없이 /model 로 다시 골라 저장되면 알림 없이 막힌 메시지가 나간다", async () => {
    const m = await mount();
    await m.sendBlocked("첫째");
    await m.pick("refused");
    await m.openPicker();
    await m.pick("saved");
    await vi.waitFor(() => expect(m.sent()).toEqual(["첫째", "첫째"]));
    expect(m.count(TEXT.repl.heldMessageReplaced)).toBe(0);
  });
});
