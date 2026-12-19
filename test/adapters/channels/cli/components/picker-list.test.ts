/**
 * 피커가 받은 높이 안에서만 그린다 — T-1163 run 20261109_t1163-picker-scroll-window §5 L1~L7·P1~P4.
 * 실제 Ink(debug — 프레임마다 화면 전체를 쓴다)로 각 피커를 단독으로 그려, 마지막 프레임의 줄 수와 내용을 본다.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { render } from "ink";
import { describe, expect, it, vi } from "vitest";
import { SkillPicker, type SkillPickerEntry } from "../../../../../src/adapters/channels/cli/components/SkillPicker.js";
import { SessionPicker, type SessionPickerEntry } from "../../../../../src/adapters/channels/cli/components/SessionPicker.js";
import { ModelPicker } from "../../../../../src/adapters/channels/cli/components/ModelPicker.js";
import type { ModelProfileEntry } from "../../../../../src/contracts/gateway/payloads.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const TEXT = cliText("ko");
const DOWN = "\u001B[B";
const noop = (): void => {};

function mountPicker(element: React.ReactElement, columns = 80) {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = columns;
  stdout.rows = 100;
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
  const app = render(element, { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return {
    app,
    frame: () => last,
    lines: () => last.replace(/\n+$/, "").split("\n"),
    press: (keys: string) => stdin.write(keys),
  };
}

const skills = (n: number, description?: string): SkillPickerEntry[] =>
  Array.from({ length: n }, (_, i) => ({ name: `skill-${i}`, tier: "active" as const, ...(description ? { description } : {}) }));
const sessions = (n: number, currentAt?: number): SessionPickerEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    sessionId: `s-${i}`,
    closedAt: "2026-11-09T03:04:00.000Z",
    preview: `preview-${i}`,
    ...(i === currentAt ? { current: true } : {}),
  }));
const models = (n: number): ModelProfileEntry[] =>
  Array.from({ length: n }, (_, i) => ({ profileId: `p-${i}`, provider: "anthropic", model: `model-${i}`, isDefault: i === 0 }) as ModelProfileEntry);

const skillPicker = (list: SkillPickerEntry[], extra: { maxRows?: number; columns?: number; title?: string; hint?: string } = {}) =>
  React.createElement(SkillPicker, { skills: list, onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT.skillPicker, ...extra });

const MORE_WORD = "아래"; // part of the ko "N above · M below" row

describe("PickerList — 피커가 높이 안에 들어온다 (T-1163)", () => {
  it("L1 넘치면 높이 안에 제목·첫 항목·'위·아래' 줄이 있다", async () => {
    const p = mountPicker(skillPicker(skills(40), { maxRows: 12, columns: 80 }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("skill-0"));
      const lines = p.lines();
      expect(lines.length).toBeLessThanOrEqual(12);
      expect(p.frame()).toContain(TEXT.skillPicker.title);
      const shown = lines.filter((l) => /skill-\d+/.test(l)).length;
      expect(p.frame()).toContain(TEXT.skillPicker.more(0, 40 - shown));
    } finally {
      p.app.unmount();
    }
  });

  it("L2 안 넘치면 항목 전부, '위·아래' 줄 없음", async () => {
    const p = mountPicker(skillPicker(skills(3), { maxRows: 12, columns: 80 }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("skill-2"));
      expect(p.frame()).toContain("skill-0");
      expect(p.frame()).not.toContain(MORE_WORD);
    } finally {
      p.app.unmount();
    }
  });

  it("L3 긴 설명·좁은 폭에서도 항목이 줄바꿈되지 않아 높이 안이다", async () => {
    const p = mountPicker(skillPicker(skills(40, "x".repeat(80)), { maxRows: 10, columns: 30 }), 30);
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("skill-0"));
      expect(p.lines().length).toBeLessThanOrEqual(10);
    } finally {
      p.app.unmount();
    }
  });

  it("L4 경고·제목이 줄바꿈돼도 높이 안이고 둘 다 보인다", async () => {
    const warning = TEXT.repl.savedModelUnavailable("p-gone");
    const p = mountPicker(
      React.createElement(ModelPicker, {
        models: models(30), onSelect: vi.fn(), onCancel: vi.fn(), cancelDisabled: true, warning,
        text: TEXT.modelPicker, maxRows: 10, columns: 20,
      }),
      20,
    );
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("model-0"));
      expect(p.lines().length).toBeLessThanOrEqual(10);
      const flat = p.lines().join("");
      expect(flat).toContain("⚠️");
      expect(flat).toContain("p-gone");
      expect(flat.replace(/\s/g, "")).toContain(TEXT.modelPicker.title(false).replace(/\s/g, ""));
    } finally {
      p.app.unmount();
    }
  });

  it("L5 ↓ 를 끝까지 눌러도 매 프레임 높이 안, 선택·제목이 보이고 끝에서 아래 0", async () => {
    const p = mountPicker(skillPicker(skills(40), { maxRows: 12, columns: 80 }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> skill-0"));
      for (let i = 1; i < 40; i++) {
        p.press(DOWN);
        await vi.waitFor(() => expect(p.frame()).toContain(`> skill-${i} `.trimEnd()));
        expect(p.lines().length).toBeLessThanOrEqual(12);
        expect(p.frame()).toContain(TEXT.skillPicker.title);
      }
      const shown = p.lines().filter((l) => /skill-\d+/.test(l)).length;
      expect(p.frame()).toContain(TEXT.skillPicker.more(40 - shown, 0));
    } finally {
      p.app.unmount();
    }
  });

  it("L6 높이가 거의 없어도 선택 항목은 보인다", async () => {
    const p = mountPicker(skillPicker(skills(10), { maxRows: 2, columns: 80 }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> skill-0"));
    } finally {
      p.app.unmount();
    }
  });

  it("L7 창 안에서 움직이면 첫 보이는 항목이 그대로다", async () => {
    const p = mountPicker(skillPicker(skills(40), { maxRows: 12, columns: 80 }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> skill-0"));
      const firstShown = () => p.lines().find((l) => /skill-\d+/.test(l));
      const before = firstShown()?.replace(">", " ");
      for (let i = 1; i <= 3; i++) {
        p.press(DOWN);
        await vi.waitFor(() => expect(p.frame()).toContain(`> skill-${i}`));
      }
      expect(firstShown()?.replace(">", " ")).toBe(before);
    } finally {
      p.app.unmount();
    }
  });

  it("P1 maxRows 를 주지 않으면 세 피커 모두 항목 전부, '위·아래' 줄 없음", async () => {
    const cases = [
      { el: skillPicker(skills(40)), last: "skill-39" },
      { el: React.createElement(SessionPicker, { sessions: sessions(40), onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT.sessionPicker }), last: "preview-39" },
      { el: React.createElement(ModelPicker, { models: models(40), onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT.modelPicker }), last: "model-39" },
    ];
    for (const c of cases) {
      const p = mountPicker(c.el);
      try {
        await vi.waitFor(() => expect(p.frame()).toContain(c.last));
        expect(p.frame()).not.toContain(MORE_WORD);
      } finally {
        p.app.unmount();
      }
    }
  });

  it("P2 선택 행에 표식이 붙는다", async () => {
    const p = mountPicker(skillPicker(skills(40), { maxRows: 12, columns: 80 }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> skill-0"));
      expect(p.frame()).not.toContain("> skill-1");
    } finally {
      p.app.unmount();
    }
  });

  it("P3 현재 항목이 창 안에 있으면 표시가 그 행에 있다", async () => {
    const s = mountPicker(
      React.createElement(SessionPicker, { sessions: sessions(40, 2), onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT.sessionPicker, maxRows: 12, columns: 80 }),
    );
    try {
      await vi.waitFor(() => expect(s.frame()).toContain("preview-0"));
      expect(s.lines().find((l) => l.includes("preview-2"))).toContain(TEXT.sessionPicker.current);
    } finally {
      s.app.unmount();
    }
    const m = mountPicker(
      React.createElement(ModelPicker, { models: models(40), currentProfileId: "p-1", onSelect: vi.fn(), onCancel: vi.fn(), text: TEXT.modelPicker, maxRows: 12, columns: 80 }),
    );
    try {
      await vi.waitFor(() => expect(m.frame()).toContain("model-1"));
      expect(m.lines().find((l) => l.includes("model-1"))).toContain("✓");
    } finally {
      m.app.unmount();
    }
  });

  it("P4 /project 로 다시 쓴 스킬 피커도 L1 과 같다", async () => {
    const projects = Array.from({ length: 40 }, (_, i) => ({ name: `proj-${i}`, tier: "active" as const }));
    const p = mountPicker(skillPicker(projects, { maxRows: 12, columns: 80, title: "전환할 프로젝트를 고르세요" }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("proj-0"));
      expect(p.lines().length).toBeLessThanOrEqual(12);
      expect(p.frame()).toContain("전환할 프로젝트를 고르세요");
      const shown = p.lines().filter((l) => /proj-\d+/.test(l)).length;
      expect(p.frame()).toContain(TEXT.skillPicker.more(0, 40 - shown));
    } finally {
      p.app.unmount();
    }
  });
});

describe("PickerList — 제목 아래 안내 줄도 높이에 센다 (T-2104)", () => {
  const HINT = "새로 만들기: /project new <이름> · 지우기: /project delete";

  it.each([80, 30])("L8·L9 폭 %i 에서 안내가 있어도 높이 안이고, 끝까지 내리면 마지막 항목이 보인다", async (columns) => {
    const p = mountPicker(skillPicker(skills(40), { maxRows: 12, columns, title: "전환", hint: HINT }), columns);
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("skill-0"));
      expect(p.lines().length).toBeLessThanOrEqual(12);
      expect(p.frame().replace(/\s+/g, "")).toContain(HINT.replace(/\s+/g, ""));
      expect(p.frame()).toContain("전환");
      const shown = p.lines().filter((l) => /skill-\d+/.test(l)).length;
      expect(p.frame()).toContain(TEXT.skillPicker.more(0, 40 - shown));
      for (let i = 0; i < 39; i++) {
        p.press(DOWN);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await vi.waitFor(() => expect(p.frame()).toContain("> skill-39"));
      expect(p.lines().length).toBeLessThanOrEqual(12);
    } finally {
      p.app.unmount();
    }
  });

  it("L10 높이가 거의 없어도 선택 항목은 보인다", async () => {
    const p = mountPicker(skillPicker(skills(40), { maxRows: 2, columns: 80, hint: HINT }));
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("> skill-0"));
    } finally {
      p.app.unmount();
    }
  });
});
