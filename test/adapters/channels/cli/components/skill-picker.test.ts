import React from "react";
import { render as inkRender, renderToString } from "ink";
import { PassThrough } from "node:stream";
import { describe, it, expect, vi } from "vitest";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import {
  DESCRIPTION_MAX,
  oneLineDescription,
  SkillPicker,
  type SkillPickerEntry,
} from "../../../../../src/adapters/channels/cli/components/SkillPicker.js";

describe("oneLineDescription — 설명 한 줄화", () => {
  it("개행을 공백으로 접는다", () => {
    expect(oneLineDescription("a\nb\r\nc")).toBe("a b c");
  });

  it("상한을 넘으면 자르고 말줄임을 붙인다", () => {
    const out = oneLineDescription("x".repeat(500));
    expect(out.length).toBe(DESCRIPTION_MAX + 1);
    expect(out.endsWith("…")).toBe(true);
  });

  it("undefined → 빈 문자열", () => {
    expect(oneLineDescription(undefined)).toBe("");
  });

  it("C5 안 보이는 문자·제어 문자는 빠진다 (T-2043)", () => {
    expect(oneLineDescription("a\u202eb\u200bc")).toBe("abc");
    expect(oneLineDescription("a\u001b[31mb")).toBe("a [31mb");
  });
});

describe("SkillPicker — 승인 필요 표식 (T-269, T-1179 기록 없는 활성 폴더)", () => {
  const render = (skills: SkillPickerEntry[], locale: "ko" | "en") =>
    renderToString(React.createElement(SkillPicker, { skills, onSelect: vi.fn(), onCancel: vi.fn(), text: cliText(locale).skillPicker }));
  const lineOf = (out: string, name: string) => out.split("\n").find((l) => l.includes(` ${name}`)) ?? "";

  it("SD-45 플래그 항목 줄에만 표식 — 정상 줄엔 ⚠ 없고 초안 줄은 초안 표식 그대로 (ko·en)", () => {
    const skills: SkillPickerEntry[] = [
      { name: "alpha", tier: "active", needsApproval: true },
      { name: "bravo", tier: "active" },
      { name: "delta", tier: "pending" },
    ];
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale).skillPicker;
      const out = render(skills, locale);
      expect(lineOf(out, "alpha")).toContain(`alpha ${text.approvalMark}`);
      expect(lineOf(out, "bravo")).not.toContain("⚠");
      expect(lineOf(out, "delta")).toContain(`delta ${text.pendingMark}`);
      expect(lineOf(out, "delta")).not.toContain(text.approvalMark);
    }
    expect(cliText("ko").skillPicker.approvalMark).toBe("⚠ 승인 필요");
    expect(render(skills, "en")).not.toMatch(/[\u3131-\uD79D]/);
  });

  it("C6 C7 이름의 안 보이는 문자는 드러나 다른 폴더와 구별된다 (T-2043)", () => {
    const out = render(["deploy", "dep\u200bloy", "\u200b\u202e", "a\nb"].map((name) => ({ name, tier: "active" as const, needsApproval: true as const })), "ko");
    for (const shown of ["deploy", "dep⟨U+200B⟩loy", "⟨U+200B⟩⟨U+202E⟩", "a⟨U+000A⟩b"]) {
      expect(lineOf(out, shown)).toContain(`${shown} ${cliText("ko").skillPicker.approvalMark}`);
    }
  });

  it("SD-46 플래그 없는 목록엔 ⚠ 가 하나도 없다 (이전 화면과 같음)", () => {
    const out = render([{ name: "alpha", tier: "active" }, { name: "delta", tier: "pending" }], "ko");
    expect(out).not.toContain("⚠");
  });
});

describe("SkillPicker — /project 가 같은 목록을 제목만 바꿔 쓴다 (T-334 §5 K1·K7·K13)", () => {
  const TEXT = cliText("ko").skillPicker;
  const skills: SkillPickerEntry[] = [
    { name: "alpha", tier: "active", description: "● 알파" },
    { name: "beta", tier: "active" },
  ];

  it("K13 title 을 주지 않으면 기존 스킬 피커 제목 그대로 (회귀)", () => {
    const out = renderToString(React.createElement(SkillPicker, { skills, onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT }));
    expect(out).toContain(TEXT.title);
  });

  it("K1 title 을 주면 그 제목이 기존 제목을 대신한다", () => {
    const out = renderToString(
      React.createElement(SkillPicker, { skills, onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT, title: "전환할 프로젝트를 고르세요" }),
    );
    expect(out).toContain("전환할 프로젝트를 고르세요");
    expect(out).not.toContain(TEXT.title);
  });

  /** 실제 Ink 로 그려 키를 눌러 본다(가짜 stdin) — session-picker.test.ts 와 같은 방식. */
  function live() {
    const noop = (): void => {};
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
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const app = inkRender(React.createElement(SkillPicker, { skills, onSelect, onCancel, text: TEXT, title: "T" }), {
      stdout: stdout as never,
      stdin: stdin as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    return { app, onSelect, onCancel, frame: () => last, press: (keys: string) => stdin.write(keys) };
  }

  it("K7 Esc 는 닫기만 — 선택(= 전환·삭제 확인) 0회", async () => {
    const p = live();
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("alpha"));
      p.press("\u001B");
      await vi.waitFor(() => expect(p.onCancel).toHaveBeenCalledTimes(1));
      expect(p.onSelect).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });

  it("K1 ↓ + Enter 는 두 번째 프로젝트를 고른다", async () => {
    const p = live();
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("alpha"));
      p.press("\u001B[B");
      await vi.waitFor(() => expect(p.frame()).toMatch(/> beta/));
      p.press("\r");
      await vi.waitFor(() => expect(p.onSelect).toHaveBeenCalledWith("beta", "active"));
      expect(p.onCancel).not.toHaveBeenCalled();
    } finally {
      p.app.unmount();
    }
  });
});

describe("SkillPicker — 안내 줄 (T-2104)", () => {
  it("K14 준 때만 제목 바로 다음 줄에 보인다", () => {
    const draw = (extra: { hint?: string }) =>
      renderToString(React.createElement(SkillPicker, {
        skills: [{ name: "alpha", tier: "active" }], onSelect: vi.fn(), onCancel: vi.fn(), text: cliText("ko").skillPicker, title: "제목", ...extra,
      })).split("\n");
    const without = draw({});
    const at = without.indexOf("제목");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(draw({ hint: "안내" })).toEqual([...without.slice(0, at + 1), "안내", ...without.slice(at + 1)]);
  });
});
