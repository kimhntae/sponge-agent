/**
 * `/resume` picker (T-021 D8) — 키 이동은 스킬 피커의 `pickerStep` 을 그대로 쓰고, 행은 닫힌 시각 + 미리보기다.
 * 실제 Ink 로 그려 키를 눌러 본다(가짜 stdin).
 */
import React from "react";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { SessionPicker, formatClosedAt, type SessionPickerEntry } from "../../../../../src/adapters/channels/cli/components/SessionPicker.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const noop = (): void => {};
const DOWN = "\u001B[B";
const ENTER = "\r";
const ESC = "\u001B";

function terminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 120;
  stdout.rows = 40;
  stdout.isTTY = true;
  let last = "";
  stdout.on("data", (chunk: Buffer) => {
    last = chunk.toString();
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
  return { stdout, stdin, frame: () => last, press: (keys: string) => stdin.write(keys) };
}

const SESSIONS: SessionPickerEntry[] = [
  { sessionId: "s-new", closedAt: "2026-10-19T03:04:00.000Z", preview: "두 번째 대화의 첫 줄" },
  { sessionId: "s-old", closedAt: "2026-10-18T03:04:00.000Z", preview: "" },
];

function start() {
  const t = terminal();
  const onSelect = vi.fn<(sessionId: string) => void>();
  const onCancel = vi.fn<() => void>();
  const app = render(
    React.createElement(SessionPicker, { sessions: SESSIONS, onSelect, onCancel, text: cliText("ko").sessionPicker }),
    { stdout: t.stdout as never, stdin: t.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
  );
  return { ...t, app, onSelect, onCancel };
}

describe("SessionPicker — /resume 목록", () => {
  it("행은 닫힌 시각과 미리보기, 미리보기가 없으면 대체 문구", async () => {
    const p = start();
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("두 번째 대화의 첫 줄"));
      expect(p.frame()).toContain(cliText("ko").sessionPicker.title);
      expect(p.frame()).toContain(formatClosedAt(SESSIONS[0]!.closedAt));
      expect(p.frame()).toContain(cliText("ko").sessionPicker.noPreview);
    } finally {
      p.app.unmount();
    }
  });

  it("C-54 ↓ + Enter 는 pickerStep 대로 두 번째 항목을 고른다", async () => {
    const p = start();
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> "));
      p.press(DOWN);
      await vi.waitFor(() => expect(p.frame()).toMatch(/> \S+ \S+\s+\(미리보기 없음\)/));
      p.press(ENTER);
      await vi.waitFor(() => expect(p.onSelect).toHaveBeenCalledWith("s-old"));
      expect(p.onCancel).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });

  it("C-66 Esc 는 닫기만 한다 — 선택(= resume RPC) 0회", async () => {
    const p = start();
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> "));
      p.press(ESC);
      await vi.waitFor(() => expect(p.onCancel).toHaveBeenCalledTimes(1));
      expect(p.onSelect).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });
});

describe("formatClosedAt", () => {
  it("ISO 를 로컬 YYYY-MM-DD HH:mm 로, 날짜가 아니면 받은 그대로", () => {
    expect(formatClosedAt("2026-10-19T03:04:00.000Z")).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatClosedAt("not-a-date")).toBe("not-a-date");
  });
});
