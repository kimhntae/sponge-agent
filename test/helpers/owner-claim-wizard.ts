/**
 * owner 확인 테스트의 조립 (T-1806) — 실제 `WizardApp` 을 가짜 터미널로 돌린다. 설정은 임시 폴더의 실제 파일이고,
 * 저장값은 운영 진입(`runSetupWizard`)과 같은 단계로 읽는다. 실행 방식 적용(`gateway.apply`)만 가짜다.
 *
 * - 난수는 부를 때마다 1, 2, 3… 으로 채운다. 그래서 n 번째 코드를 미리 안다(`nthCode`).
 * - 화면은 ANSI 를 지우기 전의 것(`raw`)도 모은다. 이름에 든 제어 문자를 찾으려면 원래 바이트가 있어야 한다.
 * - 정리 순서: 실패 규칙 지우기 → 위자드 끝내기 → `bot.stop()` 과 남은 요청 기다리기 → 서버 닫기. grammy 의 `stop()` 이
 *   `getUpdates` 를 한 번 더 보내므로, 그 답을 받기 전에 서버를 닫으면 처리 안 된 거부가 된다.
 */
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import React from "react";
import { render } from "ink";
import { expect, onTestFinished, vi } from "vitest";
import { setupText } from "../../src/adapters/channels/cli/components/setup/setup-text.js";
import { WizardApp } from "../../src/adapters/channels/cli/setup-wizard.js";
import type { TelegramClaimBot } from "../../src/adapters/channels/cli/telegram-claim.js";
import type { ClaimGatewayHold } from "../../src/adapters/channels/cli/claim-gateway-hold.js";
import { createTelegramClaimBot } from "../../src/adapters/channels/telegram/claim-bot.js";
import { maskSecret } from "../../src/adapters/channels/cli/components/setup/mask-secret.js";
import { telegramSetupDescriptor } from "../../src/adapters/channels/telegram/setup-descriptor.js";
import type { Locale } from "../../src/contracts/config/locale.js";
import { claimCodeFrom } from "../../src/core/setup/owner-claim.js";
import type { SetupEnvironment, SetupGatewayOutcome, SetupGatewayPort } from "../../src/core/setup/run-mode.js";
import { FAKE_TOKEN, startFakeTelegramApi, type FakeTelegramApi } from "./fake-telegram-api.js";
import { cleanupDir, makeTempDir } from "./temp-dir.js";
import { openTestSetup } from "./open-setup.js";
import { FakeSecurity } from "./fake-security.js";
import type { SaveSetup } from "../../src/platform/config/save-setup.js";
import { IDLE_CLAIM_PAUSE } from "./setup-gateway-port.js";
import { lastScreen } from "./ink-screen.js";

export const ENTER = "\r";
/**
 * 다시 그리기 전에 온 Enter 키 두 번. `\r\r` 은 ink 가 한 덩어리로 읽어 Enter 로 치지 않는다. 아무 일도 하지 않는 → 키를
 * 사이에 두면 한 번에 읽으면서도 Enter 이벤트 두 개로 나뉜다.
 */
export const ENTER_TWICE = `${ENTER}\u001B[C${ENTER}`;
export const ESC = "\u001B";
export const DOWN = "\u001B[B";
export const UP = "\u001B[A";
export const CTRL_C = "\u0003";
export const BOT_USERNAME = "my_sponge_bot";
/** 파일에 미리 저장해 두는 owner. */
export const SAVED_OWNER = 4242;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;?]*[A-Za-z]/g;
const noop = () => {};

/** `fill(n)` 난수로 만든 코드 — 위자드가 n 번째로 만드는 코드다. */
export const nthCode = (n: number): string => claimCodeFrom(new Uint8Array(5).fill(n));

export function countingRandomBytes() {
  const sizes: number[] = [];
  return {
    /** 난수를 읽을 때마다 그 크기. */
    sizes,
    randomBytes: (size: number): Uint8Array => {
      sizes.push(size);
      return new Uint8Array(size).fill(sizes.length);
    },
  };
}

export function fakeTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 110;
  stdout.rows = 60;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
  const rawFrames: string[] = [];
  stdout.on("data", (chunk: Buffer) => {
    rawFrames.push(chunk.toString());
  });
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
  return {
    stdout,
    stdin,
    frame: () => last().replace(ANSI, ""),
    /** 지금까지 그린 모든 화면, ANSI 를 지우기 전. */
    raw: () => rawFrames.join(""),
    press: (keys: string) => stdin.write(keys),
  };
}

/** Telegram 절만 바꿔 쓰는 설정. 모델·프로바이더는 Enter 만으로 지나간다. */
export const configWith = (telegram: Record<string, unknown>, language: Locale = "ko") => ({
  version: 1,
  language,
  providers: { claudecode: { enabled: true } },
  defaultModel: "cc-haiku",
  channels: { cli: { enabled: true }, telegram },
  tools: { web: { search: { enabled: true } } },
});

export type ClaimWizardOptions = {
  /** 저장해 둘 Telegram 절. 기본값은 다른 토큰과 `SAVED_OWNER` 다 — 밀린 글을 묻지 않는다. */
  readonly telegram?: Record<string, unknown>;
  readonly language?: Locale;
  /** 설정 파일 전체를 바꿔 쓴다(`telegram` 대신). */
  readonly config?: Record<string, unknown>;
  /** 위자드가 읽기 전에 저장소에 할 일. 설정 파일은 이미 있다. */
  readonly seed?: (at: Pick<Awaited<ReturnType<typeof openTestSetup>>, "stored" | "security">) => Promise<void>;
  /** 저장 함수를 감싼다. */
  readonly wrapSave?: (save: SaveSetup) => SaveSetup;
  readonly gatewayRunning?: boolean;
  /** 이미 있는 서버와 파일을 이어서 쓴다(다시 연 위자드). */
  readonly reuse?: { readonly api: FakeTelegramApi; readonly dir: string };
  /** 위자드를 띄우기 전에 서버에 할 일. */
  readonly before?: (api: FakeTelegramApi) => void;
  /** 만든 봇을 감싼다 — `stop()`·`start()` 를 붙잡을 때 쓴다. */
  readonly wrapBot?: (bot: TelegramClaimBot, index: number) => TelegramClaimBot;
  /** 포트의 owner 확인 쪽(Gateway 내리기·다시 켜기, T-1847). 기본값은 떠 있는 Gateway 가 없는 것. */
  readonly claimPort?: Partial<Pick<SetupGatewayPort, "pauseForOwnerClaim" | "resumeAfterOwnerClaim" | "takeNotices">>;
  /** `runSetupWizard` 처럼 밖에서 만든 보유 객체를 넘긴다(끝낼 때 그 `settled()` 를 기다리는 쪽을 흉내 낸다). */
  readonly claimHold?: ClaimGatewayHold;
};

export async function startClaimWizard(options: ClaimWizardOptions = {}) {
  const language = options.language ?? "ko";
  const text = setupText(language);
  const dir = options.reuse?.dir ?? makeTempDir("sponge-owner-claim-");
  const api = options.reuse?.api ?? (await startFakeTelegramApi({ username: BOT_USERNAME }));
  const configPath = path.join(dir, "sponge.config.json");
  if (!options.reuse) {
    const telegram = options.telegram ?? { enabled: true, botToken: "1:OTHER-FAKE", ownerId: SAVED_OWNER };
    fs.writeFileSync(configPath, JSON.stringify(options.config ?? configWith(telegram, language), null, 2));
  }
  options.before?.(api);

  const keychain = new FakeSecurity();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);

  if (options.seed) await options.seed(await openTestSetup(configPath, { security: keychain }));
  const { saved, prefill, start, stored, security } = await openTestSetup(configPath, { security: keychain });
  const savedOwner = telegramSetupDescriptor.readSavedOwner(saved.channels);
  const environment: SetupEnvironment = {
    installed: false,
    gatewayRunning: options.gatewayRunning ?? false,
    service: { available: true },
  };
  const random = countingRandomBytes();
  const stops: Promise<void>[] = [];
  const createClaimBot = vi.fn((token: string): TelegramClaimBot => {
    const bot = createTelegramClaimBot(token, api.root);
    const realStop = bot.stop.bind(bot);
    bot.stop = () => {
      const stopping = realStop();
      stops.push(stopping);
      return stopping;
    };
    return options.wrapBot?.(bot, createClaimBot.mock.calls.length) ?? bot;
  });
  const onDone = vi.fn();
  const apply = vi.fn(
    async (_request: unknown): Promise<SetupGatewayOutcome> => ({ mode: "session", gateway: { state: "off" }, gatewayLogPath: "" }),
  );
  const onAbort = vi.fn();
  const terminal = fakeTerminal();
  const app = render(
    React.createElement(WizardApp, {
      onDone,
      onAbort,
      configPath,
      environment,
      gateway: { probe: async () => environment, apply, ...IDLE_CLAIM_PAUSE, ...options.claimPort },
      prefill,
      saveSetup: options.wrapSave?.(start.save) ?? start.save,
      ...(savedOwner ? { savedOwner } : {}),
      defaultLanguage: language,
      channelSetup: telegramSetupDescriptor,
      createClaimBot,
      randomBytes: random.randomBytes,
      ...(options.claimHold ? { claimHold: options.claimHold } : {}),
    }),
    { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );

  /** 위자드를 끝내고 그 봇의 요청이 다 끝날 때까지 기다린다. 서버는 닫지 않는다. */
  let quit = false;
  const leave = async () => {
    if (quit) return;
    quit = true;
    api.clearFailures();
    app.unmount();
    await Promise.allSettled(stops);
    await api.until("남은 요청", () => !api.requests.some((r) => r.outcome === "pending"));
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUnhandled);
    expect(unhandled).toEqual([]);
  };
  onTestFinished(async () => {
    try {
      await leave();
    } finally {
      if (!options.reuse) {
        await api.close();
        cleanupDir(dir);
      }
    }
  });

  /**
   * 화면에 글자가 보인 뒤, 그 화면이 키를 받을 준비가 될 때까지 기다린다 (T-1876). ink 는 화면을 커밋에서 쓰고 `useInput` 의
   * 구독은 그 뒤 effect 에서 붙인다. 부하에서는 그 틈에 누른 키가 아직 붙지 않은 핸들러를 지나쳐 버려진다 — 확인 화면의
   * Enter 가 그렇게 사라져 다음 코드 화면이 오지 않았다. 대기 시간을 늘려서는 풀리지 않는다(키가 이미 없다).
   */
  const see = async (wanted: string) => {
    await vi.waitFor(() => expect(terminal.frame()).toContain(wanted), { timeout: 5_000 });
    await app.waitUntilRenderFlush();
  };

  /** 위자드를 띄운 뒤 채널 단계까지 Enter 로 간다. */
  const toChannel = async () => {
    for (const wanted of ["(●)", text.welcomeHint, text.provider.title, text.model.title, text.tools.title, text.skills.title]) {
      await see(wanted);
      terminal.press(ENTER);
    }
    await see(text.channel.title);
  };

  /** 채널 단계에서 토큰을 새로 넣고 다음으로 간다. 꺼져 있으면 먼저 켠다. */
  const enterToken = async (token = FAKE_TOKEN) => {
    terminal.press(terminal.frame().includes("[x] Telegram") ? "e" : " ");
    await see(text.channel.tokenPrompt);
    terminal.press(token);
    await see(`❯ ${maskSecret(token)}`);
    terminal.press(ENTER);
    await see(text.editHint);
    terminal.press(ENTER);
  };

  /** n 번째 코드가 화면에 나오고 폴링이 시작될 때까지 기다린 뒤 그 코드를 준다. */
  const waitForCode = async (n: number) => {
    const code = nthCode(n);
    await see(`${code.slice(0, 4)}-${code.slice(4)}`);
    await api.until(`${n} 번째 폴링`, () => api.isPolling());
    return code;
  };

  return {
    ...terminal,
    api,
    dir,
    configPath,
    text,
    random,
    createClaimBot,
    apply,
    onDone,
    onAbort,
    stored,
    security,
    see,
    leave,
    toChannel,
    enterToken,
    waitForCode,
    /** 기본 설정에서 첫 코드가 보일 때까지 간다. */
    toFirstCode: async () => {
      await toChannel();
      await enterToken();
      return waitForCode(1);
    },
    file: () => fs.readFileSync(configPath, "utf8"),
    savedTelegram: () => JSON.parse(fs.readFileSync(configPath, "utf8")).channels.telegram as Record<string, unknown>,
    onConfirmScreen: () => terminal.frame().includes(text.claim.confirm.question),
  };
}

export type ClaimWizard = Awaited<ReturnType<typeof startClaimWizard>>;
