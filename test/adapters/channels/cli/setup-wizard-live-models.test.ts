/**
 * T-130 C-41 — the wizard asks the injected `fetchLiveModels` for the model step's candidates; without one it
 * must still reach the model step (built-in list) rather than stall. The real WizardApp runs on a fake terminal.
 */
import React from "react";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { WizardApp } from "../../../../src/adapters/channels/cli/setup-wizard.js";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { SetupEnvironment } from "../../../../src/core/setup/run-mode.js";
import { saveNotExpected } from "../../../helpers/open-setup.js";
import { prefillFromRaw } from "../../../helpers/wizard-prefill.js";
import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { IDLE_CLAIM_PAUSE } from "../../../helpers/setup-gateway-port.js";
import { lastScreen } from "../../../helpers/ink-screen.js";

const noop = () => {};
const env: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };
const ENTER = "\r";
const SPACE = " ";

function fakeTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 100;
  stdout.rows = 40;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (on: boolean) => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  return { stdout, stdin, frame: last, press: (keys: string) => stdin.write(keys) };
}

async function toModelStep(fetchLiveModels: unknown) {
  const terminal = fakeTerminal();
  const app = render(
    React.createElement(WizardApp, {
      onDone: noop,
      onAbort: noop,
      configPath: "/tmp/does-not-matter/sponge.config.json",
      environment: env,
      gateway: { probe: async () => env, apply: vi.fn(), ...IDLE_CLAIM_PAUSE },
      prefill: prefillFromRaw({}, telegramSetupDescriptor),
      saveSetup: saveNotExpected,
      channelSetup: telegramSetupDescriptor,
      // These cases never reach the owner-claim step; a call would mean the test left its path.
      createClaimBot: () => {
        throw new Error("claim step not expected");
      },
      randomBytes: (size: number) => new Uint8Array(size),
      defaultLanguage: "en",
      fetchLiveModels: fetchLiveModels as never,
    }),
    { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  const en = setupText("en");
  await vi.waitFor(() => expect(terminal.frame()).toContain("(●) English"));
  terminal.press(ENTER);
  await vi.waitFor(() => expect(terminal.frame()).toContain(en.welcomeHint));
  terminal.press(ENTER);
  await vi.waitFor(() => expect(terminal.frame()).toContain(en.provider.title));
  // claudecode (the first row) needs no API key, so the next step is the model step.
  terminal.press(SPACE);
  await vi.waitFor(() => expect(terminal.frame()).toContain("[x]"));
  terminal.press(ENTER);
  return { ...terminal, app, en };
}

describe("WizardApp — fetchLiveModels 주입 (C-41)", () => {
  it("C-41 주입된 fetchLiveModels 를 모델 단계에서 1회 이상 부른다", async () => {
    const fetchLiveModels = vi.fn(async (_params: unknown) => []);
    const wizard = await toModelStep(fetchLiveModels);
    try {
      await vi.waitFor(() => expect(fetchLiveModels).toHaveBeenCalled());
      expect(fetchLiveModels.mock.calls[0]![0]).toMatchObject({ selectedProviders: new Set(["claudecode"]) });
    } finally {
      wizard.app.unmount();
    }
  });

  it("C-41 주입이 없어도 위저드가 멈추지 않고 모델 단계(정적 후보)에 도달한다", async () => {
    const wizard = await toModelStep(undefined);
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain(wizard.en.model.title));
    } finally {
      wizard.app.unmount();
    }
  });
});

describe("WizardApp — 업체를 바꿔 돌아온 모델 단계 (T-2118)", () => {
  const ESC = "\u001B";
  const DOWN = "\u001B[B";
  const live = (profileId: string, provider: string) => ({ profileId, provider, model: profileId, isDefault: false });

  it("T-2118 새 조회가 끝나기 전 첫 화면부터 옛 업체의 실시간 목록을 쓰지 않고, 끝나면 새 목록이 나온다", async () => {
    let finishSecond: (models: unknown[]) => void = () => {};
    const fetchLiveModels = vi
      .fn()
      .mockResolvedValueOnce([live("cc-live-old", "claudecode")])
      .mockImplementationOnce(() => new Promise((resolve) => (finishSecond = resolve)));
    const wizard = await toModelStep(fetchLiveModels);
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain("cc-live-old"));
      wizard.press(ESC);
      await vi.waitFor(() => expect(wizard.frame()).toContain(wizard.en.provider.title));
      // claudecode off; Ollama (keyless, so no key step) on.
      wizard.press(SPACE);
      await vi.waitFor(() => expect(wizard.frame()).not.toContain("[x]"));
      for (let i = 0; i < 30 && !/>[^\n]*Ollama/.test(wizard.frame()); i++) {
        const before = wizard.frame();
        wizard.press(DOWN);
        await vi.waitFor(() => expect(wizard.frame()).not.toBe(before));
      }
      wizard.press(SPACE);
      await vi.waitFor(() => expect(wizard.frame()).toMatch(/\[x\][^\n]*Ollama/));

      const frames: string[] = [];
      wizard.stdout.on("data", (chunk: Buffer) => frames.push(chunk.toString()));
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain(wizard.en.model.loading));
      expect(frames.filter((frame) => frame.includes("cc-live-old"))).toEqual([]);

      finishSecond([live("ollama:new-model", "ollama")]);
      await vi.waitFor(() => expect(wizard.frame()).toContain("> ollama:new-model"));
      expect(wizard.frame()).not.toContain("cc-live-old");
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2118 업체를 바꾸지 않고 돌아오면 조회 중에도 앞서 받은 목록을 보인다", async () => {
    const fetchLiveModels = vi
      .fn()
      .mockResolvedValueOnce([live("cc-live-old", "claudecode")])
      .mockImplementationOnce(() => new Promise(noop));
    const wizard = await toModelStep(fetchLiveModels);
    try {
      await vi.waitFor(() => expect(wizard.frame()).toContain("cc-live-old"));
      wizard.press(ESC);
      await vi.waitFor(() => expect(wizard.frame()).toContain(wizard.en.provider.title));
      wizard.press(ENTER);
      await vi.waitFor(() => expect(wizard.frame()).toContain(wizard.en.model.loading));
      expect(wizard.frame()).toContain("cc-live-old");
    } finally {
      wizard.app.unmount();
    }
  });
});
