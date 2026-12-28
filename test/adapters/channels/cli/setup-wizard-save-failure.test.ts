/**
 * T-1680 — 위자드를 연 사이에 설정이 손상·더 새 설정이 되면, 저장 거부를 위자드에서 고른 언어의 문장으로 보여 준다.
 *
 * 실제 `WizardApp` 을 가짜 터미널로 돌리고, 확정 **직전에** 임시 설정 파일(또는 그 폴더)의 상태를 바꾼다. 저장은
 * 운영과 같은 `saveWizardConfig` 다 — 저장 함수는 주입하지 않는다. 기대 문장은 같은 상태의 두 번째 파일에 직접
 * 저장해 받은 거부 오류로 계산한다(문구 원본은 한 곳).
 */
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { WizardApp } from "../../../../src/adapters/channels/cli/setup-wizard.js";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { TelegramClaimBot } from "../../../../src/adapters/channels/cli/telegram-claim.js";
import type { SetupEnvironment, SetupGatewayOutcome } from "../../../../src/core/setup/run-mode.js";
import type { Locale } from "../../../../src/contracts/config/locale.js";
import { readSavedSetup } from "../../../../src/contracts/config/saved-setup.js";
import { prefillFromConfig } from "../../../../src/core/setup/wizard-prefill.js";
import { loadWizardConfig, saveWizardConfig } from "../../../../src/platform/config/wizard-config-store.js";
import {
  describeConfigWriteRefusal,
  isConfigWriteRefusal,
  type ConfigWriteRefusal,
} from "../../../../src/platform/config/config-file.js";
import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { IDLE_CLAIM_PAUSE } from "../../../helpers/setup-gateway-port.js";
import { lastScreen } from "../../../helpers/ink-screen.js";

const noop = () => {};
const env: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };
const ENTER = "\r";
// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;?]*[A-Za-z]/g;
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const configIn = (language: Locale) => ({
  version: 1,
  language,
  providers: { anthropic: { apiKey: "sk-ant-test-AAAA1111" } },
  defaultModel: "claude-sonnet-test",
  channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "123456:test-tg-BBBB2222", ownerId: 4242 } },
});

/** The three states a config can turn into while the wizard is open. */
const corrupt = (configPath: string) => fs.writeFileSync(configPath, "{ not json");
const newer = (configPath: string) =>
  fs.writeFileSync(configPath, JSON.stringify({ ...configIn("ko"), version: 99 }));

function fakeTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 120;
  stdout.rows = 60;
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
  return { stdout, stdin, frame: () => last().replace(ANSI, ""), press: (keys: string) => stdin.write(keys) };
}

const claimBot: TelegramClaimBot = {
  api: { getMe: async () => ({ username: "unused_bot" }), getWebhookInfo: async () => ({ pending_update_count: 0 }) },
  on: noop,
  onPollingFailure: noop,
  start: () => new Promise<void>(noop),
  stop: async () => {},
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.chmodSync(dir, 0o700);
    cleanupDir(dir);
  }
});

function writeConfig(language: Locale): string {
  const dir = makeTempDir("sponge-wizard-save-");
  dirs.push(dir);
  const configPath = path.join(dir, "sponge.config.json");
  fs.writeFileSync(configPath, JSON.stringify(configIn(language), null, 2));
  return configPath;
}

/** Starts the wizard and walks to the review step of a readable saved config. */
async function atReview(
  language: Locale,
  apply = vi.fn(async (): Promise<SetupGatewayOutcome> => ({
    mode: "session",
    gateway: { state: "off" },
    gatewayLogPath: "/tmp/gateway.log",
  })),
) {
  const configPath = writeConfig(language);
  const prefill = prefillFromConfig(readSavedSetup(await loadWizardConfig(configPath)), telegramSetupDescriptor);
  const terminal = fakeTerminal();
  const onDone = vi.fn();
  const onAbort = vi.fn();
  const app = render(
    React.createElement(WizardApp, {
      onDone,
      onAbort,
      configPath,
      environment: env,
      gateway: { probe: async () => env, apply, ...IDLE_CLAIM_PAUSE },
      prefill,
      defaultLanguage: language,
      channelSetup: telegramSetupDescriptor,
      createClaimBot: () => claimBot,
      randomBytes: (size: number) => new Uint8Array(size),
    }),
    { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  const text = setupText(language);
  const languageRow = language === "ko" ? "(●) 한국어" : "(●) English";
  for (const shown of [
    languageRow,
    text.welcomeHint,
    text.provider.title,
    text.keptSecret,
    text.model.title,
    text.tools.title,
    text.skills.title,
    text.channel.title,
    text.runMode.title,
  ]) {
    await vi.waitFor(() => expect(terminal.frame()).toContain(shown));
    terminal.press(ENTER);
  }
  await vi.waitFor(() => expect(terminal.frame()).toContain(text.review.hint));
  return { app, apply, configPath, onDone, onAbort, terminal, text };
}

/** Walks to the review step, applies `spoil` to the config, then confirms and waits for the refusal. */
async function confirmAfter(language: Locale, spoil: (configPath: string) => void) {
  const run = await atReview(language);
  spoil(run.configPath);
  run.terminal.press(ENTER);
  await vi.waitFor(() => expect(run.terminal.frame()).toContain(run.text.backHint));
  return { ...run, frame: run.terminal.frame() };
}

/** Ink wraps long lines, and each side has its own temp path and backup stamp: compare without those. */
function comparable(sentence: string, configPath: string): string {
  return sentence
    .replace(/\s+/g, "")
    .split(configPath)
    .join("<config>")
    .replace(/\.corrupt-\d+/g, ".corrupt-T");
}

/** The refusal `saveWizardConfig` gives for a second file in the same state. */
async function refusalFor(spoil: (configPath: string) => void): Promise<{ error: ConfigWriteRefusal; configPath: string }> {
  const configPath = writeConfig("ko");
  spoil(configPath);
  const error: unknown = await saveWizardConfig(configPath, {} as never).then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!isConfigWriteRefusal(error)) throw new Error(`expected a config write refusal, got ${String(error)}`);
  return { error, configPath };
}

async function expected(language: Locale, spoil: (configPath: string) => void) {
  const { error, configPath } = await refusalFor(spoil);
  return {
    sentence: comparable(describeConfigWriteRefusal(error, language), configPath),
    rawMessage: comparable(error.message, configPath),
  };
}

describe("T-1680 위자드 저장 거부 — 고른 언어의 문장", () => {
  it("T-1680 W1 ko — 연 사이에 손상된 설정: 한국어 거부 문장이 보이고 영어 원문은 없으며 적용하지 않는다", async () => {
    const run = await confirmAfter("ko", corrupt);
    try {
      const want = await expected("ko", corrupt);
      const shown = comparable(run.frame, run.configPath);
      expect(shown).toContain(want.sentence);
      expect(shown).not.toContain(want.rawMessage);
      expect(run.apply).not.toHaveBeenCalled();
    } finally {
      run.app.unmount();
    }
  });

  it("T-1680 W2 en — 영어로 고르면 영어 거부 문장이다", async () => {
    const run = await confirmAfter("en", corrupt);
    try {
      const shown = comparable(run.frame, run.configPath);
      expect(shown).toContain((await expected("en", corrupt)).sentence);
      expect(shown).not.toContain((await expected("ko", corrupt)).sentence);
      expect(run.apply).not.toHaveBeenCalled();
    } finally {
      run.app.unmount();
    }
  });

  it("T-1680 W3 ko — 연 사이에 더 새 설정이 되면 한국어 거부 문장이다", async () => {
    const run = await confirmAfter("ko", newer);
    try {
      const want = await expected("ko", newer);
      const shown = comparable(run.frame, run.configPath);
      expect(shown).toContain(want.sentence);
      expect(shown).not.toContain(want.rawMessage);
      expect(run.apply).not.toHaveBeenCalled();
    } finally {
      run.app.unmount();
    }
  });

  it.skipIf(isRoot)("T-1680 W4 거부가 아닌 저장 실패(쓰기 권한 없음)는 OS 원문 그대로다", async () => {
    const run = await confirmAfter("ko", (configPath) => fs.chmodSync(path.dirname(configPath), 0o500));
    try {
      const shown = comparable(run.frame, run.configPath);
      expect(shown).toContain("EACCES");
      expect(shown).not.toContain((await expected("ko", corrupt)).sentence);
      expect(shown).not.toContain((await expected("ko", newer)).sentence);
      expect(run.apply).not.toHaveBeenCalled();
    } finally {
      run.app.unmount();
    }
  });
});

/** Enter and Ctrl+C in one write: Ink hands them over as two events with no redraw in between. */
const ENTER_THEN_CTRL_C = `${ENTER}\u0003`;
const CTRL_C = "\u0003";
const ESCAPE = "\u001B";

describe("T-2325 저장이 시작된 뒤의 Ctrl+C", () => {
  it("T-2325 Enter 와 함께 온 Ctrl+C 는 취소가 아니다", async () => {
    const run = await atReview("ko");
    try {
      fs.rmSync(run.configPath);
      run.terminal.press(ENTER_THEN_CTRL_C);
      await vi.waitFor(() => expect(run.onDone).toHaveBeenCalledTimes(1));
      expect(run.onAbort).not.toHaveBeenCalled();
      expect(run.apply).toHaveBeenCalledTimes(1);
      expect(await loadWizardConfig(run.configPath)).toMatchObject({ defaultModel: "claude-sonnet-test" });
    } finally {
      run.app.unmount();
    }
  });

  it("T-2325 확정 전 Ctrl+C 는 취소이고 아무것도 저장하지 않는다", async () => {
    const run = await atReview("ko");
    try {
      const before = fs.readFileSync(run.configPath, "utf-8");
      run.terminal.press(CTRL_C);
      await vi.waitFor(() => expect(run.onAbort).toHaveBeenCalledTimes(1));
      expect(run.onDone).not.toHaveBeenCalled();
      expect(run.apply).not.toHaveBeenCalled();
      expect(fs.readFileSync(run.configPath, "utf-8")).toBe(before);
    } finally {
      run.app.unmount();
    }
  });

  it("T-2325 저장이 거부된 화면에서는 Ctrl+C 로 취소할 수 있다", async () => {
    const run = await confirmAfter("ko", corrupt);
    try {
      run.terminal.press(CTRL_C);
      await vi.waitFor(() => expect(run.onAbort).toHaveBeenCalledTimes(1));
      expect(run.onDone).not.toHaveBeenCalled();
      expect(run.apply).not.toHaveBeenCalled();
    } finally {
      run.app.unmount();
    }
  });

  it("T-2325 저장이 거부된 뒤 다시 확정하면 다시 Ctrl+C 를 받지 않는다", async () => {
    const run = await confirmAfter("ko", corrupt);
    try {
      fs.writeFileSync(run.configPath, JSON.stringify(configIn("ko"), null, 2));
      run.terminal.press(ESCAPE);
      await vi.waitFor(() => expect(run.terminal.frame()).toContain(run.text.review.hint));
      run.terminal.press(ENTER_THEN_CTRL_C);
      await vi.waitFor(() => expect(run.onDone).toHaveBeenCalledTimes(1));
      expect(run.onAbort).not.toHaveBeenCalled();
      expect(run.apply).toHaveBeenCalledTimes(1);
    } finally {
      run.app.unmount();
    }
  });

  it("T-2325 적용 중의 Ctrl+C 는 받지 않는다", async () => {
    let finish: (outcome: SetupGatewayOutcome) => void = noop;
    const apply = vi.fn(() => new Promise<SetupGatewayOutcome>((resolve) => (finish = resolve)));
    const run = await atReview("ko", apply);
    try {
      run.terminal.press(ENTER);
      await vi.waitFor(() => expect(run.terminal.frame()).toContain(run.text.applying));
      await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      run.terminal.press(CTRL_C);
      finish({ mode: "session", gateway: { state: "off" }, gatewayLogPath: "/tmp/gateway.log" });
      await vi.waitFor(() => expect(run.onDone).toHaveBeenCalledTimes(1));
      expect(run.onAbort).not.toHaveBeenCalled();
    } finally {
      run.app.unmount();
    }
  });
});
