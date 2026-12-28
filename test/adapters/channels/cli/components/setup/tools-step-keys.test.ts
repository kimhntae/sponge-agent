/**
 * T-222 C19~C22 — the tools step draws one key line per keyed search backend and sends the typed key to the
 * backend of the line being edited; the review screen names the backend that has a key.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render, renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { ToolsStep, type KeyedBackendRow } from "../../../../../../src/adapters/channels/cli/components/setup/ToolsStep.js";
import { ReviewStep } from "../../../../../../src/adapters/channels/cli/components/setup/ReviewStep.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import { createInitialState, reduce, type WizardState } from "../../../../../../src/core/setup/wizard-machine.js";
import { telegramSetupDescriptor } from "../../../../../../src/adapters/channels/telegram/setup-descriptor.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const noop = () => {};
const DOWN = "\u001B[B";
const ENTER = "\r";

/** Just enough of a terminal for ink: keys go in through `press`, the last frame comes out of `frame`. */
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

function start(keyedBackends: KeyedBackendRow<string>[]) {
  const terminal = fakeTerminal();
  const onSetApiKey = vi.fn();
  const app = render(
    React.createElement(ToolsStep<string>, {
      webSearchEnabled: true,
      keyedBackends,
      claudeCodeSelected: false,
      onToggleWebSearch: noop,
      onSetApiKey,
      onNext: noop,
      onPrev: noop,
      error: null,
      attempted: false,
      text: setupText("ko"),
    }),
    { stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return { ...terminal, app, onSetApiKey };
}

describe("ToolsStep 키 줄 (T-222 D5)", () => {
  it("C19 한 줄: e 로 편집을 열고 키를 친 뒤 Enter 하면 (brave, 입력값) 으로 한 번 부른다", async () => {
    const step = start([{ id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: false }]);
    try {
      await vi.waitFor(() => expect(step.frame()).toContain("[e] 수정"));
      step.press("e");
      await vi.waitFor(() => expect(step.frame()).toContain("Brave API 키 입력 후 Enter:"));
      step.press("BSA-1");
      await vi.waitFor(() => expect(step.frame()).toContain("*****"));
      step.press(ENTER);
      await vi.waitFor(() => expect(step.onSetApiKey).toHaveBeenCalledTimes(1));
      expect(step.onSetApiKey).toHaveBeenCalledWith("brave", "BSA-1");
    } finally {
      step.app.unmount();
    }
  });

  it("C20 두 줄: 둘 다 그려지고 ↓ 뒤 입력은 두 번째 backend 로 간다. kept 줄은 설정됨 문구, 원문 없음", async () => {
    const step = start([
      { id: "brave", displayName: "Brave", envVar: "BRAVE_API_KEY", key: "", kept: true },
      { id: "x", displayName: "X", envVar: "X_API_KEY", key: "", kept: false },
    ]);
    try {
      await vi.waitFor(() => expect(step.frame()).toContain("✓ Brave Search (API 키 설정됨)"));
      expect(step.frame()).toContain("❯ Brave");
      expect(step.frame()).toContain("  X 키:");
      step.press(DOWN);
      await vi.waitFor(() => expect(step.frame()).toContain("❯ X"));
      step.press("e");
      await vi.waitFor(() => expect(step.frame()).toContain("X API 키 입력 후 Enter:"));
      step.press("xk");
      await vi.waitFor(() => expect(step.frame()).toContain("❯ **"));
      step.press(ENTER);
      await vi.waitFor(() => expect(step.onSetApiKey).toHaveBeenCalledTimes(1));
      expect(step.onSetApiKey).toHaveBeenCalledWith("x", "xk");
    } finally {
      step.app.unmount();
    }
  });
});

describe("문구 템플릿 (T-222 C21)", () => {
  it("C21 en 의 keySet·keyPrompt 에 Brave 를 넣으면 예전 en 문구와 같다", () => {
    const en = setupText("en").tools;
    expect(en.keySet("Brave")).toBe("✓ Brave Search (API key set)");
    expect(en.keyPrompt("Brave")).toBe("Type the Brave API key and press Enter:");
  });

  it("C21 ko 도 예전 문구와 같다", () => {
    const ko = setupText("ko").tools;
    expect(ko.keySet("Brave")).toBe("✓ Brave Search (API 키 설정됨)");
    expect(ko.keyPrompt("Brave")).toBe("Brave API 키 입력 후 Enter:");
  });
});

describe("Review 의 검색 backend 표시 (T-222 C22)", () => {
  const review = (state: WizardState) =>
    renderToString(
      React.createElement(ReviewStep, { state, onConfirm: noop, onPrev: noop, text: setupText("ko"), configPath: "/c.json" }),
      { columns: 100 },
    );
  const base = (): WizardState => {
    let state = createInitialState(telegramSetupDescriptor.displayName, undefined, undefined, "ko");
    state = reduce(state, { type: "toggle_provider", provider: "anthropic" });
    state = reduce(state, { type: "set_model", model: "m" });
    return { ...state, step: "review" };
  };

  it("C22 brave 키가 있으면 Brave, 없으면 없음 표시", () => {
    const withKey = reduce(base(), { type: "set_search_api_key", backend: "brave", key: "k" });
    expect(review(withKey)).toContain("Brave");
    expect(review(base())).toContain(setupText("ko").review.noBackend("Brave"));
  });
});
