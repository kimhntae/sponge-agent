/**
 * T-1816 U6·S1~S8 — the three secret inputs of the setup wizard (API key, Telegram token, web search key) never draw
 * a typed value past its 4th character, while typing or after Enter; a value of 8 characters or fewer is not drawn at
 * all. Only the screen changes: the value handed upward is exactly what was typed. Fake values only.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";
import { ApiKeyStep } from "../../../../../../src/adapters/channels/cli/components/setup/ApiKeyStep.js";
import { ChannelStep } from "../../../../../../src/adapters/channels/cli/components/setup/ChannelStep.js";
import { ToolsStep } from "../../../../../../src/adapters/channels/cli/components/setup/ToolsStep.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const noop = () => {};
const ENTER = "\r";
const LONG = "FAKE-abcdefgh-12345";
const SHORT = "Qz9#Xv7!";
const text = setupText("ko");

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

type Step = { frame: () => string; press: (keys: string) => void; onValue: ReturnType<typeof vi.fn>; stop: () => void; open: () => Promise<void> };

function mount(element: React.ReactElement, onValue: ReturnType<typeof vi.fn>, opener: string | null, ready: string): Step {
  const terminal = fakeTerminal();
  const app = render(element, { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return {
    frame: terminal.frame,
    press: terminal.press,
    onValue,
    stop: () => app.unmount(),
    open: async () => {
      if (opener !== null) {
        await vi.waitFor(() => expect(terminal.frame()).toContain("[e] 수정"));
        terminal.press(opener);
      }
      await vi.waitFor(() => expect(terminal.frame()).toContain(ready));
    },
  };
}

const INPUTS: { name: string; start: () => Step }[] = [
  {
    name: "ApiKeyStep",
    start: () => {
      const onValue = vi.fn();
      return mount(
        React.createElement(ApiKeyStep, {
          provider: "anthropic", currentValue: "", kept: false, onKeep: noop, index: 0, total: 1,
          onSubmit: onValue, onPrev: noop, error: null, attempted: false, text,
        }),
        onValue, null, "API 키",
      );
    },
  },
  {
    name: "ChannelStep",
    start: () => {
      const onValue = vi.fn();
      return mount(
        React.createElement(ChannelStep, {
          telegramEnabled: true, telegramToken: "", tokenKept: false, onToggleTelegram: noop, onSetToken: onValue,
          onNext: noop, onPrev: noop, error: null, attempted: false, text,
        }),
        onValue, "e", text.typing,
      );
    },
  },
  {
    name: "ToolsStep",
    start: () => {
      const onValue = vi.fn();
      return mount(
        React.createElement(ToolsStep<string>, {
          webSearchEnabled: true, keyedBackends: [{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: false }],
          claudeCodeSelected: false, onToggleWebSearch: noop, onSetApiKey: (_id: string, key: string) => onValue(key),
          onNext: noop, onPrev: noop, error: null, attempted: false, text,
        }),
        onValue, "e", text.typing,
      );
    },
  },
];

/** Every window of `size` characters of the value from index `from` on. */
function windows(value: string, from: number, size: number): string[] {
  const out: string[] = [];
  for (let i = from; i + size <= value.length; i++) out.push(value.slice(i, i + size));
  return out;
}

describe.each(INPUTS)("$name 비밀값 가리기 (T-1816)", ({ start }) => {
  it("S1~S3 긴 값: 입력 중·입력 뒤 모두 앞 4자와 *, 5번째 글자부터는 화면에 없다 / S7 올라간 값은 원문 그대로", async () => {
    const step = start();
    try {
      await step.open();
      step.press(LONG);
      await vi.waitFor(() => expect(step.frame()).toContain("FAKE" + "*".repeat(15)));
      for (const w of windows(LONG, 4, 3)) expect(step.frame()).not.toContain(w);

      step.press(ENTER);
      await vi.waitFor(() => expect(step.onValue).toHaveBeenCalledTimes(1));
      expect(step.onValue).toHaveBeenCalledWith(LONG);
      if (step.frame().includes("FAKE")) {
        for (const w of windows(LONG, 4, 3)) expect(step.frame()).not.toContain(w);
      }
    } finally {
      step.stop();
    }
  });

  it("S6 8자 이하 값: 입력 중·입력 뒤 모두 값의 글자가 없다", async () => {
    const step = start();
    try {
      await step.open();
      step.press(SHORT);
      await vi.waitFor(() => expect(step.frame()).toContain("*".repeat(SHORT.length)));
      for (const w of windows(SHORT, 0, 2)) expect(step.frame()).not.toContain(w);

      step.press(ENTER);
      await vi.waitFor(() => expect(step.onValue).toHaveBeenCalledWith(SHORT));
      for (const w of windows(SHORT, 0, 2)) expect(step.frame()).not.toContain(w);
    } finally {
      step.stop();
    }
  });

  it("U6 끝에 줄바꿈이 붙은 붙여넣기: 같은 함수로 그려지고 올라간 값에는 줄바꿈이 없다", async () => {
    const step = start();
    try {
      await step.open();
      step.press(LONG + ENTER);
      await vi.waitFor(() => expect(step.onValue).toHaveBeenCalledTimes(1));
      expect(step.onValue).toHaveBeenCalledWith(LONG);
      for (const w of windows(LONG, 4, 3)) expect(step.frame()).not.toContain(w);
    } finally {
      step.stop();
    }
  });

  it("S8 빈 값: 안내 문구가 그대로 나온다", async () => {
    const step = start();
    try {
      await step.open();
      expect(step.frame()).toContain(text.typing);
    } finally {
      step.stop();
    }
  });
});
