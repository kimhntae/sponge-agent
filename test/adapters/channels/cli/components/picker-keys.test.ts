/**
 * T-554 T19 — 세 피커(스킬·세션·모델)가 같은 키 전이 `pickerStep` 을 쓴다.
 * 위쪽 `pickerStep` 케이스는 skill-picker.test.ts 에서 기대값 그대로 옮겨 왔다.
 * ModelPicker 는 공용 전이 앞에서 두 규칙을 더 건다 — 빈 목록 Enter 는 무동작, cancelDisabled 면 Esc 무동작.
 */
import React from "react";
import { render } from "ink";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { pickerKeyOf, pickerStep } from "../../../../../src/adapters/channels/cli/components/picker-keys.js";
import { ModelPicker } from "../../../../../src/adapters/channels/cli/components/ModelPicker.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { ModelProfileEntry } from "../../../../../src/contracts/gateway/payloads.js";

describe("pickerStep — 스킬 피커 키 전이", () => {
  it("끝에서 멈춘다 (순환하지 않음)", () => {
    expect(pickerStep(0, "up", 3)).toEqual({ kind: "move", index: 0 });
    expect(pickerStep(2, "down", 3)).toEqual({ kind: "move", index: 2 });
  });

  it("↓를 여러 번 눌러도 인덱스는 범위 안", () => {
    let index = 0;
    for (let i = 0; i < 5; i++) {
      const step = pickerStep(index, "down", 3);
      if (step.kind !== "move") throw new Error("move expected");
      index = step.index;
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(3);
    }
    expect(index).toBe(2);
  });

  it("Enter → 현재 인덱스 선택", () => {
    expect(pickerStep(1, "enter", 3)).toEqual({ kind: "select", index: 1 });
  });

  it("Esc → 닫기", () => {
    expect(pickerStep(2, "escape", 3)).toEqual({ kind: "close" });
  });

  it("빈 목록: 이동은 0에 머물고 Enter는 선택 없이 닫는다", () => {
    expect(pickerStep(0, "down", 0)).toEqual({ kind: "move", index: 0 });
    expect(pickerStep(0, "up", 0)).toEqual({ kind: "move", index: 0 });
    expect(pickerStep(0, "enter", 0)).toEqual({ kind: "close" });
  });
});

describe("pickerKeyOf — Ink 키 플래그 → 피커 키", () => {
  const none = { upArrow: false, downArrow: false, return: false, escape: false };
  it("T19 네 키만 피커 키가 되고 나머지는 무시", () => {
    expect(pickerKeyOf({ ...none, upArrow: true })).toBe("up");
    expect(pickerKeyOf({ ...none, downArrow: true })).toBe("down");
    expect(pickerKeyOf({ ...none, return: true })).toBe("enter");
    expect(pickerKeyOf({ ...none, escape: true })).toBe("escape");
    expect(pickerKeyOf(none)).toBeUndefined();
  });
});

const noop = (): void => {};
const DOWN = "\u001B[B";
const UP = "\u001B[A";
const ENTER = "\r";
const ESC = "\u001B";
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

const MODELS: ModelProfileEntry[] = [
  { profileId: "p-a", provider: "anthropic", model: "model-a", isDefault: true },
  { profileId: "p-b", provider: "openai", model: "model-b", isDefault: false },
];

function startModelPicker(models: ModelProfileEntry[], cancelDisabled?: boolean) {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.isTTY = true;
  let last = "";
  stdout.on("data", (chunk: Buffer) => {
    last = chunk.toString();
  });
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const onSelect = vi.fn<(profileId: string) => void>();
  const onCancel = vi.fn<() => void>();
  const app = render(
    React.createElement(ModelPicker, {
      models, onSelect, onCancel, text: cliText("ko").modelPicker,
      ...(cancelDisabled !== undefined ? { cancelDisabled } : {}),
    }),
    { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return { app, onSelect, onCancel, frame: () => last, press: (keys: string) => stdin.write(keys) };
}

describe("ModelPicker — 공용 pickerStep 위에서 이 run 전 동작 그대로 (T19)", () => {
  it("T19 ↓ + Enter 는 두 번째 모델을 고른다, 끝에서 ↓ 는 멈춘다", async () => {
    const p = startModelPicker(MODELS);
    try {
      await vi.waitFor(() => expect(p.frame()).toMatch(/> model-a/));
      p.press(DOWN);
      await vi.waitFor(() => expect(p.frame()).toMatch(/> model-b/));
      p.press(DOWN);
      await settle();
      expect(p.frame()).toMatch(/> model-b/);
      p.press(ENTER);
      await vi.waitFor(() => expect(p.onSelect).toHaveBeenCalledWith("p-b"));
      expect(p.onCancel).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });

  it("T19 ↑ 는 처음에서 멈추고, Esc 는 닫기만 한다", async () => {
    const p = startModelPicker(MODELS);
    try {
      await vi.waitFor(() => expect(p.frame()).toMatch(/> model-a/));
      p.press(UP);
      await settle();
      expect(p.frame()).toMatch(/> model-a/);
      p.press(ESC);
      await vi.waitFor(() => expect(p.onCancel).toHaveBeenCalledTimes(1));
      expect(p.onSelect).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });

  it("T19 C15 cancelDisabled 면 Esc 는 무동작 — 닫히지 않고 선택은 계속된다", async () => {
    const p = startModelPicker(MODELS, true);
    try {
      await vi.waitFor(() => expect(p.frame()).toMatch(/> model-a/));
      p.press(ESC);
      await settle();
      p.press(ENTER);
      await vi.waitFor(() => expect(p.onSelect).toHaveBeenCalledWith("p-a"));
      expect(p.onCancel).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });

  it("T19 C15 빈 목록 Enter 는 무동작 — 선택도 닫기도 없다(공용 전이의 close 를 따르지 않음)", async () => {
    const p = startModelPicker([]);
    try {
      await vi.waitFor(() => expect(p.frame()).toContain(cliText("ko").modelPicker.title(true)));
      p.press(ENTER);
      await settle();
      expect(p.onSelect).not.toHaveBeenCalled();
      expect(p.onCancel).not.toHaveBeenCalled();
      p.press(ESC);
      await vi.waitFor(() => expect(p.onCancel).toHaveBeenCalledTimes(1));
    } finally {
      p.app.unmount();
    }
  });
});
