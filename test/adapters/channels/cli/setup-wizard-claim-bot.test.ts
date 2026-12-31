/**
 * T-556 A13 C-WZ1 — the wizard's owner-claim step polls the bot the caller injected (`createClaimBot`), built from the
 * token in the channel slot; the screen creates no bot of its own and touches no network. The real WizardApp runs on a
 * fake terminal, with the channel prefilled from a saved token so the claim step is the step after the channel step.
 */
import React from "react";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { WizardApp } from "../../../../src/adapters/channels/cli/setup-wizard.js";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { TelegramClaimBot } from "../../../../src/adapters/channels/cli/telegram-claim.js";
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
const TOKEN = "123456:claim-token";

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

function fakeBot() {
  const getMe = vi.fn(async () => ({ username: "sponge_claim_bot" }));
  const bot: TelegramClaimBot = {
    api: { getMe, getWebhookInfo: async () => ({ pending_update_count: 0 }) },
    on: noop,
    onPollingFailure: noop,
    // Polling never ends on its own in this test; the step's cleanup stops it.
    start: () => new Promise<void>(noop),
    stop: async () => {},
  };
  return { bot, getMe };
}

describe("WizardApp — owner claim 봇 주입 (T-556 A13)", () => {
  it("C-WZ1 claim 단계는 주입된 createClaimBot 을 채널 토큰으로 한 번 부르고 그 봇에 getMe 를 묻는다", async () => {
    const { bot, getMe } = fakeBot();
    const createClaimBot = vi.fn((_token: string) => bot);
    const terminal = fakeTerminal();
    const app = render(
      React.createElement(WizardApp, {
        onDone: noop,
        onAbort: noop,
        configPath: "/tmp/does-not-matter/sponge.config.json",
        environment: env,
        gateway: { probe: async () => env, apply: vi.fn(), ...IDLE_CLAIM_PAUSE },
        prefill: prefillFromRaw({ channels: { telegram: { enabled: true, botToken: TOKEN } } }, telegramSetupDescriptor),
        saveSetup: saveNotExpected,
        defaultLanguage: "en",
        // No live listing: the model step offers the built-in candidates.
        channelSetup: telegramSetupDescriptor,
        createClaimBot,
        randomBytes: (size: number) => new Uint8Array(size),
      }),
      { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
    );
    const en = setupText("en");
    try {
      await vi.waitFor(() => expect(terminal.frame()).toContain("(●) English"));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(terminal.frame()).toContain(en.welcomeHint));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(terminal.frame()).toContain(en.provider.title));
      // claudecode (the first row) needs no API key, so the next step is the model step.
      terminal.press(SPACE);
      await vi.waitFor(() => expect(terminal.frame()).toContain("[x]"));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(terminal.frame()).toContain(en.model.title));
      // The step remounts when the live listing settles; a key pressed before that is lost.
      await vi.waitFor(() => expect(terminal.frame()).not.toContain(en.model.loading));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(terminal.frame()).toContain(en.tools.title));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(terminal.frame()).toContain(en.skills.title));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(terminal.frame()).toContain(en.channel.title));
      expect(createClaimBot).not.toHaveBeenCalled();
      terminal.press(ENTER);
      await vi.waitFor(() => expect(createClaimBot).toHaveBeenCalledTimes(1));
      expect(createClaimBot).toHaveBeenCalledWith(TOKEN);
      await vi.waitFor(() => expect(getMe).toHaveBeenCalled());
    } finally {
      app.unmount();
    }
  });
});
