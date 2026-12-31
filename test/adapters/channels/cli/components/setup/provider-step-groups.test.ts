/**
 * T-130 C-35·C-36 — the provider step draws the descriptors by setup group, and the cursor walks the flat list
 * (headings are never a stop). A fake terminal drives the real wizard, as `setup-screens.test.ts` does.
 */
import React from "react";
import { render, renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { ProviderStep } from "../../../../../../src/adapters/channels/cli/components/setup/ProviderStep.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { WizardApp } from "../../../../../../src/adapters/channels/cli/setup-wizard.js";
import { PROVIDER_DESCRIPTORS, type ProviderId } from "../../../../../../src/contracts/providers/descriptor.js";
import type { Locale } from "../../../../../../src/contracts/config/locale.js";
import type { SetupEnvironment } from "../../../../../../src/core/setup/run-mode.js";
import { saveNotExpected } from "../../../../../helpers/open-setup.js";
import { prefillFromRaw } from "../../../../../helpers/wizard-prefill.js";
import { telegramSetupDescriptor } from "../../../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { IDLE_CLAIM_PAUSE } from "../../../../../helpers/setup-gateway-port.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const noop = () => {};
const ORDER = ["claudecode", "anthropic", "openai", "google"] as const;
const labelOf = (id: string) => PROVIDER_DESCRIPTORS.find((d) => d.id === id)!.setupLabel;

describe("ProviderStep 렌더 (C-35)", () => {
  // T-137 D9: the gateway group got its first members, so its heading shows; T-138 D1 did the same for the local one.
  it.each<Locale>(["ko", "en"])("C-35 [%s] primary 머리글 1개, gateway 머리글 1개(T-137), local 머리글 1개(T-138), 라벨은 claudecode·anthropic·openai·google 순", (locale) => {
    const text = setupText(locale).provider;
    const out = renderToString(
      React.createElement(ProviderStep, {
        selected: new Set<ProviderId>(),
        cursor: 0,
        onMoveCursor: noop,
        onToggle: noop,
        onNext: noop,
        onPrev: noop,
        error: null,
        attempted: false,
        text,
      }),
      { columns: 100 },
    );
    expect(out.split(text.groups.primary).length - 1).toBe(1);
    expect(out.split(text.groups.gateway).length - 1).toBe(1);
    expect(out.split(text.groups.local).length - 1).toBe(1);
    const positions = ORDER.map((id) => out.indexOf(labelOf(id)));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

// T-137 D9 — the five openai-chat vendors in the provider step (§5 W1–W5).
describe("ProviderStep — openai-chat 업체 5곳 (T-137 W1–W5)", () => {
  const render = (locale: Locale) => {
    const text = setupText(locale).provider;
    const out = renderToString(
      React.createElement(ProviderStep, {
        selected: new Set<ProviderId>(),
        cursor: 0,
        onMoveCursor: noop,
        onToggle: noop,
        onNext: noop,
        onPrev: noop,
        error: null,
        attempted: false,
        text,
      }),
      { columns: 100 },
    );
    return { text, out, lines: out.split("\n") };
  };
  const lineOf = (lines: string[], label: string) => {
    const found = lines.filter((l) => l.includes(`] ${label}`));
    expect(found, label).toHaveLength(1);
    return found[0]!;
  };

  it.each<Locale>(["ko", "en"])("W1 [%s] Together 행에는 괄호 힌트도 claudecode 문구도 없다", (locale) => {
    const { text, lines } = render(locale);
    const line = lineOf(lines, "Together AI");
    expect(line).not.toContain("(");
    expect(line).not.toContain(text.claudeCodeHint);
  });

  it.each<Locale>(["ko", "en"])("W2 [%s] claudecode 행은 claudecode 문구를 괄호로 단다", (locale) => {
    const { text, lines } = render(locale);
    expect(lineOf(lines, labelOf("claudecode"))).toContain(`(${text.claudeCodeHint})`);
  });

  it.each<Locale>(["ko", "en"])("W3 [%s] 키 모양 힌트", (locale) => {
    const { lines } = render(locale);
    expect(lineOf(lines, "OpenRouter")).toContain("(sk-or-...)");
    expect(lineOf(lines, "DeepSeek")).toContain("(sk-...)");
    expect(lineOf(lines, "Groq")).toContain("(gsk_...)");
    expect(lineOf(lines, "Fireworks AI")).toContain("(fw_...)");
  });

  it.each<Locale>(["ko", "en"])("W4 [%s] deepseek 은 primary 묶음, 게이트웨이 머리글 아래 openrouter·groq·together·fireworks 순", (locale) => {
    const { text, out } = render(locale);
    const gatewayAt = out.indexOf(text.groups.gateway);
    expect(gatewayAt).toBeGreaterThan(0);
    expect(out.indexOf("DeepSeek")).toBeGreaterThan(out.indexOf(text.groups.primary));
    expect(out.indexOf("DeepSeek")).toBeLessThan(gatewayAt);
    const positions = ["OpenRouter", "Groq", "Together AI", "Fireworks AI"].map((label) => out.indexOf(label));
    expect(positions.every((p) => p > gatewayAt)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("W4 게이트웨이 머리글 문구 (ko·en)", () => {
    expect(setupText("ko").provider.groups.gateway).toBe("게이트웨이·호스팅");
    expect(setupText("en").provider.groups.gateway).toBe("Gateways & hosting");
  });

  it("W5 라벨", () => {
    expect(["openrouter", "deepseek", "groq", "together", "fireworks"].map(labelOf)).toEqual([
      "OpenRouter",
      "DeepSeek",
      "Groq",
      "Together AI",
      "Fireworks AI",
    ]);
  });
});

// T-149 — the two anthropic-messages vendors sit in the primary group after DeepSeek, with no hint (§5 B2).
describe("ProviderStep — anthropic-messages 업체 2곳 (T-149 B2)", () => {
  it.each<Locale>(["ko", "en"])("B2 [%s] MiniMax·Kimi Coding 은 주요 묶음의 DeepSeek 뒤, 게이트웨이 머리글 앞, 괄호 없음", (locale) => {
    const text = setupText(locale).provider;
    const out = renderToString(
      React.createElement(ProviderStep, {
        selected: new Set<ProviderId>(),
        cursor: 0,
        onMoveCursor: noop,
        onToggle: noop,
        onNext: noop,
        onPrev: noop,
        error: null,
        attempted: false,
        text,
      }),
      { columns: 100 },
    );
    const at = (label: string) => out.indexOf(`] ${label}`);
    expect(at("DeepSeek")).toBeGreaterThan(0);
    expect(at("MiniMax")).toBeGreaterThan(at("DeepSeek"));
    expect(at("Kimi Coding")).toBeGreaterThan(at("MiniMax"));
    expect(at("Kimi Coding")).toBeLessThan(out.indexOf(text.groups.gateway));
    for (const label of ["MiniMax", "Kimi Coding"]) {
      const line = out.split("\n").find((l) => l.includes(`] ${label}`))!;
      expect(line, label).not.toContain("(");
    }
  });
});

// T-138 D10 — the local model servers sit in the local group with their own keyless hint (§5 L25).
describe("ProviderStep — 로컬 모델 서버 (T-138 L25)", () => {
  it.each<Locale>(["ko", "en"])("T-138 L25 [%s] 로컬 머리글 뒤 Ollama·LM Studio·vLLM, 힌트는 localServerHint · claudecode 는 claudeCodeHint 그대로", (locale) => {
    const text = setupText(locale).provider;
    const out = renderToString(
      React.createElement(ProviderStep, {
        selected: new Set<ProviderId>(),
        cursor: 0,
        onMoveCursor: noop,
        onToggle: noop,
        onNext: noop,
        onPrev: noop,
        error: null,
        attempted: false,
        text,
      }),
      { columns: 120 },
    );
    const lines = out.split("\n");
    const lineOf = (label: string) => lines.find((l) => l.includes(`] ${label}`))!;
    const heading = out.indexOf(text.groups.local);
    expect(heading).toBeGreaterThan(out.indexOf(text.groups.gateway));
    let last = heading;
    for (const label of ["Ollama", "LM Studio", "vLLM"]) {
      const at = out.indexOf(`] ${label}`);
      expect(at, label).toBeGreaterThan(last);
      last = at;
      expect(lineOf(label), label).toContain(`(${text.localServerHint})`);
      expect(lineOf(label), label).not.toContain(text.claudeCodeHint);
    }
    expect(lineOf(labelOf("claudecode"))).toContain(`(${text.claudeCodeHint})`);
    expect(lineOf(labelOf("claudecode"))).not.toContain(text.localServerHint);
  });
});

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

const env: SetupEnvironment = { installed: false, gatewayRunning: false, service: { available: true } };
const UP = "\u001B[A";
const DOWN = "\u001B[B";
const ENTER = "\r";
const SPACE = " ";

describe("ProviderStep 커서 (C-36)", () => {
  async function startAtProviderStep() {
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
        fetchLiveModels: async () => [],
      }),
      { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
    );
    const en = setupText("en");
    await vi.waitFor(() => expect(terminal.frame()).toContain("(●) English"));
    terminal.press(ENTER);
    await vi.waitFor(() => expect(terminal.frame()).toContain(en.welcomeHint));
    terminal.press(ENTER);
    await vi.waitFor(() => expect(terminal.frame()).toContain(en.provider.title));
    return { ...terminal, app, en };
  }

  /** The labels with a [x] in the latest frame, in screen order. */
  const checked = (frame: string) => ORDER.filter((id) => frame.split("\n").some((l) => l.includes("[x]") && l.includes(labelOf(id))));
  const cursorLine = (frame: string) => frame.split("\n").filter((l) => l.includes("> "));

  it("C-36 커서 0→3 으로 옮기며 Space → claudecode·anthropic·openai·google 이 차례로 토글된다", async () => {
    const wizard = await startAtProviderStep();
    try {
      const seen: string[][] = [];
      for (let i = 0; i < ORDER.length; i++) {
        if (i > 0) {
          wizard.press(DOWN);
          // Wait for the cursor to land before toggling (the toggle reads the rendered cursor).
          await vi.waitFor(() => expect(cursorLine(wizard.frame())[0]).toContain(labelOf(ORDER[i]!)));
        }
        wizard.press(SPACE);
        const want = ORDER.slice(0, i + 1);
        await vi.waitFor(() => expect(checked(wizard.frame())).toEqual(want));
        seen.push([...checked(wizard.frame())]);
      }
      expect(seen.map((s) => s.length)).toEqual([1, 2, 3, 4]);
    } finally {
      wizard.app.unmount();
    }
  });

  it("C-36 맨 위에서 ↑ 를 눌러도 머리글로 가지 않는다 — Space 는 여전히 claudecode, 커서 줄은 provider 라벨", async () => {
    const wizard = await startAtProviderStep();
    try {
      wizard.press(UP);
      wizard.press(UP);
      wizard.press(SPACE);
      await vi.waitFor(() => expect(checked(wizard.frame())).toEqual(["claudecode"]));
      const lines = cursorLine(wizard.frame());
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(labelOf("claudecode"));
      expect(lines[0]).not.toContain(wizard.en.provider.groups.primary);
    } finally {
      wizard.app.unmount();
    }
  });
});
