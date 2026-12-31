// T-2119 — 키 단계를 떠날 때 업체에 키를 확인한다. 실제 WizardApp 을 가짜 터미널에서 돌리고 나온 프레임을 모두 모은다.
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupText } from "../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { WizardApp, type CheckProviderKey } from "../../../../src/adapters/channels/cli/setup-wizard.js";
import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import type { SetupEnvironment } from "../../../../src/core/setup/run-mode.js";
import type { KeyCheckResult } from "../../../../src/core/setup/wizard-machine.js";
import { saveNotExpected } from "../../../helpers/open-setup.js";
import { IDLE_CLAIM_PAUSE } from "../../../helpers/setup-gateway-port.js";
import { prefillFromRaw } from "../../../helpers/wizard-prefill.js";
import { lastScreen } from "../../../helpers/ink-screen.js";

const noop = () => {};
const ENTER = "\r";
const ESC = "\u001B";
const SAVED = "FAKE-T2119-canary-saved";
const TYPED = "FAKE-T2119-canary-typed";
const SECOND = "FAKE-T2119-canary-second";
const THIRD = "FAKE-T2130-canary-third";
const en = setupText("en");
const REJECTED = "The Anthropic API key is wrong or has expired.";
const UNCONFIRMED = en.apiKey.unconfirmed("Anthropic");
const env: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };

const open: { unmount: () => void }[] = [];
afterEach(() => {
  for (const app of open.splice(0)) app.unmount();
});

/** The wizard on its key step, with Anthropic's key saved. */
async function onKeyStep(checkProviderKey?: CheckProviderKey) {
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 40, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  const frame = lastScreen(stdout);
  const frames: string[] = [];
  let onFrame: (frame: string) => void = noop;
  stdout.on("data", (chunk: Buffer) => {
    const shown = chunk.toString();
    frames.push(shown);
    onFrame(shown);
  });
  const press = (keys: string) => void stdin.write(keys);
  const app = render(
    React.createElement(WizardApp, {
      onDone: noop,
      onAbort: noop,
      configPath: "/tmp/does-not-matter/sponge.config.json",
      environment: env,
      gateway: { probe: async () => env, apply: vi.fn(), ...IDLE_CLAIM_PAUSE },
      prefill: prefillFromRaw({ language: "en", providers: { anthropic: { apiKey: SAVED } } }, telegramSetupDescriptor),
      saveSetup: saveNotExpected,
      channelSetup: telegramSetupDescriptor,
      createClaimBot: () => {
        throw new Error("claim step not expected");
      },
      randomBytes: (size: number) => new Uint8Array(size),
      defaultLanguage: "en",
      ...(checkProviderKey ? { checkProviderKey } : {}),
    }),
    { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  open.push(app);
  const shows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  await shows("(●) English");
  press(ENTER);
  await shows(en.welcomeHint);
  press(ENTER);
  await shows(en.provider.title);
  press(ENTER);
  await shows(en.keptSecret);
  const type = async (key: string) => {
    press(key);
    await shows(key.slice(0, 4) + "*".repeat(key.length - 4));
  };
  /** Runs `act` once, inside the write of the first frame from now on that has `text` — before the app does anything else. */
  const atFrame = (text: string, act: () => void) => {
    onFrame = (shown) => {
      if (!shown.includes(text)) return;
      onFrame = noop;
      act();
    };
  };
  /** S8: the frames were collected, and no key is on any of them. */
  const noKeyShown = () => {
    expect(frames.length).toBeGreaterThan(4);
    expect(frames.join("")).toContain("Anthropic");
    expect(frames.join("")).not.toContain("canary");
  };
  return { frame, press, shows, type, atFrame, noKeyShown };
}

/** A check whose answers the test gives by hand. */
function heldCheck() {
  const answers: ((result: KeyCheckResult) => void)[] = [];
  const check = vi.fn<CheckProviderKey>(() => new Promise((resolve) => void answers.push(resolve)));
  return { check, answer: (n: number, result: KeyCheckResult) => answers[n]!(result) };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("setup 의 키 확인 (T-2119)", () => {
  it("S1·S7·S8 답이 올 때까지 확인 중이라고 보이고, Enter 를 더 쳐도 한 번만 묻는다", async () => {
    const { check, answer } = heldCheck();
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    wizard.press(ENTER);
    // Its own chunk: two Enters in one chunk read as a multi-line paste.
    await new Promise((resolve) => setImmediate(resolve));
    wizard.press(ENTER);
    await wizard.shows(en.apiKey.checking);
    wizard.press(ENTER);
    await settle();
    expect(wizard.frame()).not.toContain(en.model.title);
    expect(check.mock.calls).toEqual([[{ provider: "anthropic", apiKey: TYPED }]]);
    answer(0, "accepted");
    await wizard.shows(en.model.title);
    expect(wizard.frame()).not.toContain(UNCONFIRMED);
    wizard.noKeyShown();
  });

  it("S2·S8 거절되면 같은 화면에서 이유를 말하고 빈 칸에 새 키를 받는다", async () => {
    const check = vi.fn<CheckProviderKey>().mockResolvedValueOnce("rejected").mockResolvedValueOnce("accepted");
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    wizard.press(ENTER);
    await wizard.shows(REJECTED);
    expect(wizard.frame()).not.toContain("****");
    expect(wizard.frame()).not.toContain(en.model.title);
    await wizard.type(SECOND);
    wizard.press(ENTER);
    await wizard.shows(en.model.title);
    expect(check.mock.calls.map(([params]) => params.apiKey)).toEqual([TYPED, SECOND]);
    wizard.noKeyShown();
  });

  it.each([
    ["S3 확인하지 못하면", async (): Promise<KeyCheckResult> => "unconfirmed"],
    ["S4 확인이 오류로 끝나면", async (): Promise<KeyCheckResult> => { throw new Error(`boom ${TYPED}`); }],
  ])("%s 경고와 함께 모델 단계로 넘어간다", async (_name, check) => {
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    wizard.press(ENTER);
    await wizard.shows(en.model.title);
    expect(wizard.frame()).toContain(UNCONFIRMED);
    wizard.noKeyShown();
  });

  it("S5·S8 저장된 키를 그대로 두어도 확인하고, 거절되면 새로 받는다", async () => {
    const check = vi.fn<CheckProviderKey>().mockResolvedValue("rejected");
    const wizard = await onKeyStep(check);
    wizard.press(ENTER);
    await wizard.shows(REJECTED);
    expect(check.mock.calls).toEqual([[{ provider: "anthropic", apiKey: SAVED }]]);
    expect(wizard.frame()).not.toContain(en.keptSecret);
    wizard.noKeyShown();
  });

  it("S6 확인 중에 Esc 로 돌아가면 늦은 답이 화면을 옮기지 않는다", async () => {
    const { check, answer } = heldCheck();
    const wizard = await onKeyStep(check);
    wizard.press(ENTER);
    await wizard.shows(en.apiKey.checking);
    wizard.press(ESC);
    await wizard.shows(en.provider.title);
    answer(0, "accepted");
    await settle();
    expect(wizard.frame()).toContain(en.provider.title);
    wizard.noKeyShown();
  });

  it("S9 확인 함수가 없으면 바로 모델 단계로 간다", async () => {
    const wizard = await onKeyStep();
    wizard.press(ENTER);
    await wizard.shows(en.model.title);
    expect(wizard.frame()).not.toContain(UNCONFIRMED);
  });
});

/** Moves the provider cursor down to `label` and toggles it. */
async function toggle(wizard: Awaited<ReturnType<typeof onKeyStep>>, label: string, after: "[x]" | "[ ]") {
  await vi.waitFor(() => {
    if (!new RegExp(`> \\[.\\] ${label}`).test(wizard.frame())) wizard.press("\u001B[B");
    expect(wizard.frame()).toMatch(new RegExp(`> \\[.\\] ${label}`));
  });
  wizard.press(" ");
  await wizard.shows(`> ${after} ${label}`);
}

describe("거절 뒤 입력 (T-2130)", () => {
  const masked = (key: string) => key.slice(0, 4) + "*".repeat(key.length - 4);

  it("N1 거절 화면이 나온 바로 그 순간 넣은 키가 모두 들어간다", async () => {
    const check = vi.fn<CheckProviderKey>().mockResolvedValueOnce("rejected").mockResolvedValueOnce("accepted");
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    wizard.atFrame(REJECTED, () => wizard.press(THIRD));
    wizard.press(ENTER);
    await wizard.shows(REJECTED);
    await wizard.shows(masked(THIRD));
    wizard.press(ENTER);
    await wizard.shows(en.model.title);
    expect(check.mock.calls.map(([params]) => params.apiKey)).toEqual([TYPED, THIRD]);
    wizard.noKeyShown();
  });

  it("N2 두 번째로 거절돼도 칸이 비고, 그 뒤에 친 키만 넘어간다", async () => {
    const check = vi
      .fn<CheckProviderKey>()
      .mockResolvedValueOnce("rejected")
      .mockResolvedValueOnce("rejected")
      .mockResolvedValueOnce("accepted");
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    wizard.press(ENTER);
    await wizard.shows(REJECTED);
    await wizard.type(SECOND);
    let second = "";
    wizard.atFrame(REJECTED, () => {
      second = wizard.frame();
      wizard.press(THIRD);
    });
    wizard.press(ENTER);
    await vi.waitFor(() => expect(second).toContain(REJECTED));
    expect(second).not.toContain("****");
    await wizard.shows(masked(THIRD));
    wizard.press(ENTER);
    await wizard.shows(en.model.title);
    expect(check.mock.calls.map(([params]) => params.apiKey)).toEqual([TYPED, SECOND, THIRD]);
    wizard.noKeyShown();
  });

  it("N3 거절 화면이 나온 순간부터 한 글자씩 친 키도 순서대로 모두 들어간다", async () => {
    const check = vi.fn<CheckProviderKey>().mockResolvedValueOnce("rejected").mockResolvedValueOnce("accepted");
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    const [first = "", ...rest] = THIRD;
    let typed = Promise.resolve();
    wizard.atFrame(REJECTED, () => {
      wizard.press(first);
      typed = (async () => {
        for (const letter of rest) {
          await new Promise((resolve) => setImmediate(resolve));
          wizard.press(letter);
        }
      })();
    });
    wizard.press(ENTER);
    await wizard.shows(REJECTED);
    await typed;
    await wizard.shows(masked(THIRD));
    wizard.press(ENTER);
    await wizard.shows(en.model.title);
    expect(check.mock.calls.map(([params]) => params.apiKey)).toEqual([TYPED, THIRD]);
    wizard.noKeyShown();
  });

  it("N4 업체를 바꿔 고르면 새 업체의 칸은 비어 있다", async () => {
    const check = vi.fn<CheckProviderKey>().mockResolvedValue("accepted");
    const wizard = await onKeyStep(check);
    await wizard.type(TYPED);
    wizard.press(ESC);
    await wizard.shows(en.provider.title);
    await toggle(wizard, "Anthropic", "[ ]");
    await toggle(wizard, "OpenAI", "[x]");
    wizard.press(ENTER);
    await wizard.shows(en.apiKey.title("OpenAI"));
    expect(wizard.frame()).not.toContain("****");
    wizard.noKeyShown();
  });

  it("N4 앞 업체의 키 칸에서 바로 넘어와도 새 업체의 칸은 비어 있다", async () => {
    const check = vi.fn<CheckProviderKey>().mockResolvedValue("accepted");
    const wizard = await onKeyStep(check);
    wizard.press(ESC);
    await wizard.shows(en.provider.title);
    await toggle(wizard, "OpenAI", "[x]");
    wizard.press(ENTER);
    await wizard.shows(en.apiKey.title("Anthropic"));
    await wizard.type(TYPED);
    wizard.press(ENTER);
    await wizard.shows(en.apiKey.title("OpenAI"));
    expect(wizard.frame()).not.toContain("****");
    wizard.noKeyShown();
  });
});
