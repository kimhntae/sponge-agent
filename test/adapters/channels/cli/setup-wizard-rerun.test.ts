/**
 * TC-DAEMON-54 를 옮긴 테스트(T-1513) — 다시 돌린 setup 은 저장된 설정에서 시작하고, 건드리지 않으면 설정 파일이 그대로다.
 *
 * 실제 `WizardApp` 을 가짜 터미널로 돌린다. 설정은 임시 폴더의 **실제 파일**이고, 미리 채움은 운영 진입(`runSetupWizard`)과
 * 같은 세 단계(파일 읽기 → 경계 파서 → core)를 지나며, 확정 때의 저장도 그 파일에 실제로 일어난다. 실행 방식 적용
 * (`gateway.apply`)만 가짜다 — Gateway 를 띄우는 쪽은 `setup-gateway*.test.ts` 가 본다.
 *
 * 화면은 처음부터 끝까지 **누적**해서 본다 — 비밀이 어느 한 프레임에라도 나왔는지 세야 하기 때문이다(W-4 가 수집기 자체를 확인).
 * 파일 비교는 JSON 을 읽은 뒤의 깊은 비교다(TC 의 `jq -S` 의미 비교와 같다) — 저장이 키 순서·공백을 바꾸는 것은 변경이 아니다.
 */
import fs from "node:fs";
import path from "node:path";
import stringWidth from "string-width";
import React from "react";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { WizardApp } from "../../../../src/adapters/channels/cli/setup-wizard.js";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { TelegramClaimBot } from "../../../../src/adapters/channels/cli/telegram-claim.js";
import type { SetupEnvironment, SetupGatewayOutcome } from "../../../../src/core/setup/run-mode.js";
import { createDisabledSkillsSource, saveSkillEnabled } from "../../../../src/platform/config/skill-switches.js";
import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { openTestSetup } from "../../../helpers/open-setup.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import type { BuiltinSkillItem } from "../../../../src/contracts/skills/builtin-admin.js";
import { IDLE_CLAIM_PAUSE } from "../../../helpers/setup-gateway-port.js";
import { lastScreen } from "../../../helpers/ink-screen.js";

const noop = () => {};
const env: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };
const ENTER = "\r";
const UP = "\u001B[A";
const DOWN = "\u001B[B";
const ko = setupText("ko");

/** TC-DAEMON-54 사전조건의 카나리 설정 그대로. */
const CANARY_CONFIG = {
  version: 1,
  language: "ko",
  providers: { anthropic: { apiKey: "sk-ant-canary-AAAA1111" }, claudecode: { enabled: true } },
  defaultModel: "cc-haiku",
  channels: { cli: { enabled: true }, telegram: { enabled: true, botToken: "123456:canary-tg-BBBB2222", ownerId: 4242 } },
  tools: { web: { search: { enabled: true, brave: { apiKey: "brave-canary-CCCC3333" } } } },
};

/** What saving leaves of a config that held the canaries: no key, and the place they went to (T-2433). */
const moved = <T extends typeof CANARY_CONFIG>(config: T) => ({
  ...config,
  providers: { ...config.providers, anthropic: {} },
  channels: { ...config.channels, telegram: { enabled: true, ownerId: 4242 } },
  tools: { web: { search: { enabled: true, brave: {} } } },
  secrets: { store: "keychain" },
});

/** The three keys as the store gives them back. */
async function storedKeys(wizard: Wizard): Promise<unknown[]> {
  const reads = await Promise.all(["provider.anthropic", "telegram.bot-token", "search.brave"].map((name) => wizard.stored.read(name)));
  return reads.map((read) => (read.kind === "found" ? read.value : read.kind));
}
const CANARIES = ["sk-ant-canary-AAAA1111", "123456:canary-tg-BBBB2222", "brave-canary-CCCC3333"];

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;?]*[A-Za-z]/g;

function fakeTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 120;
  stdout.rows = 60;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
  let all = "";
  stdout.on("data", (chunk: Buffer) => {
    all += chunk.toString().replace(ANSI, "");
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
    /** Every frame drawn so far, ANSI stripped. */
    all: () => all,
    press: (keys: string) => stdin.write(keys),
  };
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
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function writeConfig(config: unknown): string {
  const dir = makeTempDir("sponge-wizard-rerun-");
  dirs.push(dir);
  const configPath = path.join(dir, "sponge.config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

function readConfig(configPath: string): unknown {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Starts the wizard the way `runSetupWizard` does: from the saved file, through the boundary parser, into core. */
async function startWizard(configPath: string, listBuiltinSkills?: () => Promise<readonly BuiltinSkillItem[]>) {
  const { prefill, start, stored, security } = await openTestSetup(configPath);
  const terminal = fakeTerminal();
  const createClaimBot = vi.fn((_token: string) => claimBot);
  const apply = vi.fn(async (): Promise<SetupGatewayOutcome> => ({
    mode: "session",
    gateway: { state: "off" },
    gatewayLogPath: "/tmp/gateway.log",
  }));
  const done = vi.fn();
  const app = render(
    React.createElement(WizardApp, {
      onDone: done,
      onAbort: noop,
      configPath,
      environment: env,
      gateway: { probe: async () => env, apply, ...IDLE_CLAIM_PAUSE },
      prefill,
      saveSetup: start.save,
      defaultLanguage: "en",
      channelSetup: telegramSetupDescriptor,
      createClaimBot,
      randomBytes: (size: number) => new Uint8Array(size),
      ...(listBuiltinSkills ? { listBuiltinSkills } : {}),
    }),
    { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return { app, terminal, createClaimBot, apply, done, stored, security };
}

type Wizard = Awaited<ReturnType<typeof startWizard>>;

/** Waits for `text` on the current frame, records that frame, then presses `keys`. */
async function step(wizard: Wizard, text: string, keys: string, frames: Record<string, string>, name: string): Promise<void> {
  await vi.waitFor(() => expect(wizard.terminal.frame()).toContain(text));
  frames[name] = wizard.terminal.frame();
  wizard.terminal.press(keys);
}

/**
 * Walks the whole wizard. `apiKeyInput` is typed on the API key step before Enter (empty: keep the saved key).
 * Returns the frame of every step by name.
 */
async function walk(wizard: Wizard, apiKeyInput = ""): Promise<Record<string, string>> {
  const frames: Record<string, string> = {};
  await step(wizard, "(●) 한국어", ENTER, frames, "language");
  await step(wizard, ko.welcomeHint, ENTER, frames, "welcome");
  await step(wizard, ko.provider.title, ENTER, frames, "provider");
  await vi.waitFor(() => expect(wizard.terminal.frame()).toContain(ko.keptSecret));
  frames["apiKey"] = wizard.terminal.frame();
  if (apiKeyInput !== "") {
    wizard.terminal.press(apiKeyInput);
    // The field masks what is typed after the first four characters.
    const masked = apiKeyInput.slice(0, 4) + "*".repeat(apiKeyInput.length - 4);
    await vi.waitFor(() => expect(wizard.terminal.frame()).toContain(masked));
  }
  wizard.terminal.press(ENTER);
  await step(wizard, ko.model.title, ENTER, frames, "model");
  await step(wizard, ko.tools.title, ENTER, frames, "tools");
  await step(wizard, ko.skills.title, ENTER, frames, "skills");
  await step(wizard, ko.channel.title, ENTER, frames, "channel");
  // The step right after the channel step: with an owner already saved it is the run-mode step, not the claim.
  await vi.waitFor(() => expect(wizard.terminal.frame()).toContain(ko.runMode.title));
  frames["afterChannel"] = wizard.terminal.frame();
  // Session mode is the upper row.
  wizard.terminal.press(UP);
  await vi.waitFor(() => expect(wizard.terminal.frame()).toMatch(/>\s*\(●\)\s*세션 모드|>\s*세션 모드|●\s*세션 모드/));
  wizard.terminal.press(ENTER);
  await step(wizard, ko.secretPlace.title, ENTER, frames, "secretPlace");
  await step(wizard, ko.review.hint, ENTER, frames, "review");
  await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledTimes(1));
  return frames;
}

describe("TC-DAEMON-54 다시 돌린 setup — 저장된 설정에서 시작하고 건드리지 않으면 파일이 그대로 (T-1513)", () => {
  it("W-1 Enter 만으로 끝까지 가면 각 스텝이 저장된 값으로 미리 채워져 있고, 비밀은 화면에 없고, 키는 저장소로 가고 설정 파일의 나머지는 그대로다", async () => {
    const configPath = writeConfig(CANARY_CONFIG);
    const wizard = await startWizard(configPath);
    try {
      const frames = await walk(wizard);

      expect(frames["provider"]).toMatch(/\[x\][^\n]*Anthropic/);
      expect(frames["provider"]).toMatch(/\[x\][^\n]*Claude Code/);
      expect(frames["apiKey"]).toContain("설정됨 — 그대로 두려면 Enter");
      // cc-haiku is a built-in candidate, so its own row carries the mark and the cursor.
      expect(frames["model"]).toMatch(/>\s*cc-haiku \(현재 설정\)/);
      expect(frames["tools"]).toMatch(/키:\s*설정됨/);
      expect(frames["channel"]).toMatch(/\[x\][^\n]*Telegram/);
      expect(frames["channel"]).toMatch(/토큰:\s*설정됨/);
      expect(wizard.createClaimBot).not.toHaveBeenCalled();
      expect(wizard.terminal.all()).not.toContain(ko.claim.title);
      expect(frames["afterChannel"]).toContain(ko.runMode.title);
      expect(frames["review"]).toMatch(/기본 모델:\s*cc-haiku/);
      expect(frames["review"]).toContain("Telegram (owner ID 4242)");

      expect(wizard.apply).toHaveBeenCalledWith(expect.objectContaining({ mode: "session" }));
      expect(readConfig(configPath)).toEqual(moved(CANARY_CONFIG));
      expect(await storedKeys(wizard)).toEqual(CANARIES);
      expect(count(wizard.terminal.all(), "canary")).toBe(0);
    } finally {
      wizard.app.unmount();
    }
  });

  it("W-2 API 키 스텝에서 새 키만 넣으면 보관되는 anthropic 키만 새 값이고 나머지는 그대로다", async () => {
    const configPath = writeConfig(CANARY_CONFIG);
    const wizard = await startWizard(configPath);
    try {
      await walk(wizard, "sk-new-KEY9");

      expect(readConfig(configPath)).toEqual(moved(CANARY_CONFIG));
      expect(await storedKeys(wizard)).toEqual(["sk-new-KEY9", ...CANARIES.slice(1)]);
      expect(count(wizard.terminal.all(), "canary")).toBe(0);
      expect(wizard.terminal.all()).not.toContain("sk-new-KEY9");
    } finally {
      wizard.app.unmount();
    }
  });

  it("W-3 저장된 기본 모델이 후보 밖이면 맨 위에 (현재 설정) 으로 올라오고 Enter 만으로 바뀌지 않는다", async () => {
    const config = { ...CANARY_CONFIG, defaultModel: "cc-retired-model" };
    const configPath = writeConfig(config);
    const wizard = await startWizard(configPath);
    try {
      const frames = await walk(wizard);

      const modelLines = frames["model"]!.split("\n").filter((line) => /cc-|\(claudecode\)|\(anthropic\)/.test(line));
      expect(modelLines[0]).toMatch(/>\s*cc-retired-model \(현재 설정\)/);
      expect(readConfig(configPath)).toEqual(moved(config));
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2118 Anthropic 을 끄고 Claude Code 를 켠 뒤 Enter 만 쳐도 저장 모델은 Claude Code 의 것이다", async () => {
    const { claudecode: _off, ...providers } = CANARY_CONFIG.providers;
    const configPath = writeConfig({ ...CANARY_CONFIG, providers, defaultModel: "claude-sonnet-5-5" });
    const wizard = await startWizard(configPath);
    const frames: Record<string, string> = {};
    try {
      await step(wizard, "(●) 한국어", ENTER, frames, "language");
      await step(wizard, ko.welcomeHint, ENTER, frames, "welcome");
      // Claude Code is the first row, Anthropic the second.
      await step(wizard, ko.provider.title, " ", frames, "provider");
      await vi.waitFor(() => expect(wizard.terminal.frame()).toMatch(/\[x\][^\n]*Claude Code/));
      wizard.terminal.press("\u001B[B");
      await vi.waitFor(() => expect(wizard.terminal.frame()).toMatch(/>[^\n]*Anthropic/));
      wizard.terminal.press(" ");
      await vi.waitFor(() => expect(wizard.terminal.frame()).not.toMatch(/\[x\][^\n]*Anthropic/));
      wizard.terminal.press(ENTER);
      await step(wizard, ko.model.title, ENTER, frames, "model");
      await step(wizard, ko.tools.title, ENTER, frames, "tools");
  await step(wizard, ko.skills.title, ENTER, frames, "skills");
      await step(wizard, ko.channel.title, ENTER, frames, "channel");
      await step(wizard, ko.runMode.title, ENTER, frames, "runMode");
      await step(wizard, ko.secretPlace.title, ENTER, frames, "secretPlace");
      await step(wizard, ko.review.hint, ENTER, frames, "review");
      await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledTimes(1));

      expect(frames["model"]).not.toContain("claude-");
      expect(frames["model"]).not.toContain("현재 설정");
      // Enter saves the row the cursor starts on, which is one of Claude Code's.
      const cursorModel = />\s*(cc-\S+) \(claudecode\)/.exec(frames["model"]!)?.[1];
      expect(cursorModel).toBeDefined();
      expect(readConfig(configPath)).toMatchObject({ providers: { claudecode: { enabled: true } }, defaultModel: cursorModel });
    } finally {
      wizard.app.unmount();
    }
  });

  it("W-4 화면 수집기는 그려진 글자를 실제로 모은다 — canary 0건이 빈 수집으로 거짓 통과하지 않는다", async () => {
    const terminal = fakeTerminal();
    terminal.stdout.write("first canary-probe frame");
    terminal.stdout.write("second frame");
    await vi.waitFor(() => expect(terminal.all()).toContain("second frame"));
    expect(count(terminal.all(), "canary")).toBe(1);
    expect(terminal.frame()).toBe("second frame");
  });
});

describe("T-2235 setup 의 스킬 선택 — 실제 설정 파일", () => {
  /** A three-skill list whose on/off state comes from the config file, as the real one does. */
  const listFrom = (configPath: string) => async (): Promise<readonly BuiltinSkillItem[]> => {
    const off = await createDisabledSkillsSource({ configPath })();
    return ["github", "weather", "web-access"].map((name) => ({ name, enabled: !off.has(name), missingBins: [], missingEnvs: [] }));
  };

  async function toSkills(wizard: Wizard): Promise<Record<string, string>> {
    const frames: Record<string, string> = {};
    await step(wizard, "(●) 한국어", ENTER, frames, "language");
    await step(wizard, ko.welcomeHint, ENTER, frames, "welcome");
    await step(wizard, ko.provider.title, ENTER, frames, "provider");
    await step(wizard, ko.keptSecret, ENTER, frames, "apiKey");
    await step(wizard, ko.model.title, ENTER, frames, "model");
    await step(wizard, ko.tools.title, ENTER, frames, "tools");
    await vi.waitFor(() => expect(wizard.terminal.frame()).toContain(ko.skills.title));
    return frames;
  }

  async function finish(wizard: Wizard): Promise<Record<string, string>> {
    const frames: Record<string, string> = {};
    await step(wizard, ko.skills.title, ENTER, frames, "skills");
    await step(wizard, ko.channel.title, ENTER, frames, "channel");
    await step(wizard, ko.runMode.title, ENTER, frames, "runMode");
    await step(wizard, ko.secretPlace.title, ENTER, frames, "secretPlace");
    await step(wizard, ko.review.hint, ENTER, frames, "review");
    await vi.waitFor(() => expect(wizard.apply).toHaveBeenCalledTimes(1));
    return frames;
  }

  async function switchWeather(wizard: Wizard): Promise<void> {
    await vi.waitFor(() => expect(wizard.terminal.frame()).toContain("[x] weather"));
    wizard.terminal.press(DOWN);
    await vi.waitFor(() => expect(wizard.terminal.frame()).toMatch(/> \[x\] weather/));
    wizard.terminal.press(" ");
    await vi.waitFor(() => expect(wizard.terminal.frame()).toMatch(/> \[ \] weather/));
  }

  const disabledIn = (configPath: string) => (readConfig(configPath) as { skills?: { disabled?: string[] } }).skills?.disabled;

  it("T-2235 F1·F5 끈 스킬이 확인 화면과 설정 파일에 같이 남는다 — Space 한 번은 한 번만 바꾸고 스텝에 머문다", async () => {
    const configPath = writeConfig(CANARY_CONFIG);
    const wizard = await startWizard(configPath, listFrom(configPath));
    try {
      await toSkills(wizard);
      await switchWeather(wizard);
      expect(wizard.terminal.frame()).toContain(ko.skills.title);
      expect(wizard.terminal.frame()).toContain(ko.footerHint);
      const frames = await finish(wizard);
      expect(frames["review"]).toMatch(/끈 스킬:\s*weather/);
      expect(disabledIn(configPath)).toEqual(["weather"]);
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2235 F2 CLI 에서 끈 스킬은 [ ] 로 시작하고, Enter 만 치면 끈 목록이 그대로다", async () => {
    const config = { ...CANARY_CONFIG, skills: { disabled: ["weather"] } };
    const configPath = writeConfig(config);
    const wizard = await startWizard(configPath, listFrom(configPath));
    try {
      await toSkills(wizard);
      await vi.waitFor(() => expect(wizard.terminal.frame()).toContain("[ ] weather"));
      await finish(wizard);
      expect(readConfig(configPath)).toEqual(moved(config));
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2235 F3·F4 위자드가 떠 있는 동안 밖에서 끈 값도, 먼저 꺼 둔 값도 남는다", async () => {
    const configPath = writeConfig({ ...CANARY_CONFIG, skills: { disabled: ["web-access"] } });
    const wizard = await startWizard(configPath, listFrom(configPath));
    try {
      await toSkills(wizard);
      await switchWeather(wizard);
      await saveSkillEnabled(configPath, "github", false);
      await finish(wizard);
      expect(new Set(disabledIn(configPath))).toEqual(new Set(["web-access", "github", "weather"]));
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2235 F6 미충족 줄의 Space 는 저장까지 새지 않고, 이미 끈 값도 남는다", async () => {
    const config = { ...CANARY_CONFIG, skills: { disabled: ["weather"] } };
    const configPath = writeConfig(config);
    const unmet = async (): Promise<readonly BuiltinSkillItem[]> => [
      { name: "github", enabled: true, missingBins: ["gh"], missingEnvs: [] },
      { name: "weather", enabled: false, missingBins: [], missingEnvs: ["X_KEY"] },
    ];
    const wizard = await startWizard(configPath, unmet);
    try {
      await toSkills(wizard);
      await vi.waitFor(() => expect(wizard.terminal.frame()).toContain("> [-] github"));
      wizard.terminal.press(" ");
      wizard.terminal.press(DOWN);
      await vi.waitFor(() => expect(wizard.terminal.frame()).toContain("> [-] weather"));
      wizard.terminal.press(" ");
      // That Space draws nothing, so give ink its own read before the next key.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await finish(wizard);
      expect(readConfig(configPath)).toEqual(moved(config));
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2235 E1·E2 목록을 못 읽으면 화면에 알리고, 끈 목록을 건드리지 않고 끝까지 간다", async () => {
    const config = { ...CANARY_CONFIG, skills: { disabled: ["weather"] } };
    const configPath = writeConfig(config);
    const wizard = await startWizard(configPath, async () => {
      throw new Error("unreadable");
    });
    try {
      await toSkills(wizard);
      await vi.waitFor(() => expect(wizard.terminal.frame()).toContain("내장 스킬 목록을 읽지 못했습니다"));
      wizard.terminal.press(DOWN);
      wizard.terminal.press(" ");
      wizard.terminal.press(UP);
      await finish(wizard);
      expect(readConfig(configPath)).toEqual(moved(config));
    } finally {
      wizard.app.unmount();
    }
  });

  it("T-2382 80칸 위자드에서 환경 변수 셋이 두 줄에 다 보이고, 넓히면 한 줄에 다 들어간다", async () => {
    const names = ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "GOOGLE_CALENDAR_REFRESH_TOKEN"];
    const configPath = writeConfig(CANARY_CONFIG);
    const wizard = await startWizard(configPath, async () => [{ name: "calendar", enabled: true, missingBins: [], missingEnvs: names }]);
    const detail = () => {
      const lines = wizard.terminal.frame().split("\n");
      const at = lines.findIndex((l) => l.includes("calendar — "));
      return [lines[at] ?? "", lines[at + 1] ?? ""] as const;
    };
    try {
      wizard.terminal.stdout.columns = 80;
      wizard.terminal.stdout.emit("resize");
      await toSkills(wizard);
      await vi.waitFor(() => expect(detail()[1]).toContain(names[2]));
      for (const name of names) expect(detail().join("\n")).toContain(name);
      expect(detail()[0]).not.toContain("…");
      for (const line of wizard.terminal.frame().split("\n")) expect(stringWidth(line)).toBeLessThanOrEqual(80);
      wizard.terminal.stdout.columns = 200;
      wizard.terminal.stdout.emit("resize");
      await vi.waitFor(() => expect(detail()[0]).toContain("지금은 쓰이지 않습니다."));
      expect(detail()[1].trim()).toBe("");
    } finally {
      wizard.app.unmount();
    }
  });
});
