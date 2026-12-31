/**
 * 피커가 받은 높이 안에서만 그린다 — T-1163 run 20261109_t1163-picker-scroll-window §5 L1~L7·P1~P4.
 * 실제 Ink(debug — 프레임마다 화면 전체를 쓴다)로 각 피커를 단독으로 그려, 마지막 프레임의 줄 수와 내용을 본다.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { Box, render, Text } from "ink";
import { describe, expect, it, vi } from "vitest";
import { SkillPicker, type SkillPickerEntry } from "../../../../../src/adapters/channels/cli/components/SkillPicker.js";
import { SessionPicker, type SessionPickerEntry } from "../../../../../src/adapters/channels/cli/components/SessionPicker.js";
import { ModelPicker } from "../../../../../src/adapters/channels/cli/components/ModelPicker.js";
import type { ModelProfileEntry } from "../../../../../src/contracts/gateway/payloads.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { lastScreen } from "../../../../helpers/ink-screen.js";

const TEXT = cliText("ko");
const DOWN = "\u001B[B";
const noop = (): void => {};

function mountPicker(element: React.ReactElement, columns = 80) {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = columns;
  stdout.rows = 100;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  const app = render(element, { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false });
  return {
    app,
    frame: last,
    lines: () => last().replace(/\n+$/, "").split("\n"),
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

describe("PickerList — 내장 구역이 있어도 높이 안 (T-2234)", () => {
  const builtins = (n: number, unmet?: string): SkillPickerEntry[] =>
    Array.from({ length: n }, (_, i) => ({
      tier: "builtin" as const, name: `b-${i}`, enabled: true, ...(unmet ? { unmet: { bins: [], envs: [unmet] } } : {}),
    }));
  const toggling = (list: SkillPickerEntry[], columns: number) =>
    React.createElement(SkillPicker, {
      skills: list, onSelect: vi.fn(), onCancel: vi.fn(), onToggle: vi.fn(), text: TEXT.skillPicker, maxRows: 12, columns,
    });

  it.each([80, 30])("T-2234 H1 폭 %i — 끝까지 내려가는 동안 매 프레임이 높이 안이고 선택 행이 보인다", async (columns) => {
    const list = [...skills(20), ...builtins(20)];
    const p = mountPicker(toggling(list, columns), columns);
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("skill-0"));
      for (let i = 1; i < list.length; i++) {
        p.press(DOWN);
        const name = list[i]!.name;
        await vi.waitFor(() => expect(p.lines().find((l) => l.startsWith("> "))).toContain(name));
        expect(p.lines().length).toBeLessThanOrEqual(12);
      }
    } finally {
      p.app.unmount();
    }
  });

  it("T-2234 H2 폭보다 긴 사유도 행을 늘리지 않는다", async () => {
    const p = mountPicker(toggling(builtins(10, "x".repeat(120)), 30), 30);
    try {
      await vi.waitFor(() => expect(p.frame()).toContain("b-0"));
      expect(p.lines().length).toBeLessThanOrEqual(12);
      expect(p.lines().find((l) => l.startsWith("> "))).toContain("b-0");
    } finally {
      p.app.unmount();
    }
  });

  it.each([
    ["C1", 20, 20],
    ["C2", 1, 20],
    ["C2", 20, 1],
    ["C3", 0, 20],
    ["C3", 20, 0],
  ])("T-2260 %s 프로젝트 %i + 내장 %i — '위·아래 N개' 는 매 프레임 고를 수 있는 항목만 센다", async (label, layer, builtin) => {
    const UP = "\u001B[A";
    const list = [...skills(layer), ...builtins(builtin)];
    const names = list.map((s) => s.name);
    const nameIn = (line: string | undefined) => line?.match(/\b(?:skill|b)-\d+\b/)?.[0];
    const p = mountPicker(toggling(list, 80));
    const firsts = new Set<string>();
    const lasts = new Set<string>();
    const check = async (selected: number) => {
      await vi.waitFor(() => expect(nameIn(p.lines().find((l) => l.startsWith("> ")))).toBe(names[selected]));
      const shown = p.lines().map(nameIn).filter((n) => n !== undefined);
      const first = shown[0]!;
      const last = shown[shown.length - 1]!;
      firsts.add(first);
      lasts.add(last);
      expect(p.frame()).toContain(TEXT.skillPicker.more(names.indexOf(first), names.length - 1 - names.indexOf(last)));
    };
    try {
      await check(0);
      for (let i = 1; i < names.length; i++) {
        p.press(DOWN);
        await check(i);
      }
      for (let i = names.length - 2; i >= 0; i--) {
        p.press(UP);
        await check(i);
      }
      if (label === "C1") {
        // 구분 줄이 창 경계에 걸린 프레임을 실제로 지났다.
        expect(firsts).toContain("b-0");
        expect(lasts).toContain("skill-19");
      }
    } finally {
      p.app.unmount();
    }
  });
});

describe("PickerList — 구분 줄이 있어도 창은 한 항목씩 밀린다 (T-2261)", () => {
  const UP = "\u001B[A";
  const HEADING = TEXT.skillPicker.builtinHeading;
  const builtins = (n: number): SkillPickerEntry[] =>
    Array.from({ length: n }, (_, i) => ({ tier: "builtin" as const, name: `b-${i}`, enabled: true }));
  const mixed = (layer: number, builtin: number) => [...skills(layer), ...builtins(builtin)];
  const MIXES = [[20, 20], [30, 9], [1, 20], [20, 1]] as const;

  /** 피커 하나와, 키를 누르며 매 프레임 움직임 규칙 M 을 보는 도우미. */
  function walker(element: React.ReactElement, names: string[], columns = 80) {
    const p = mountPicker(element, columns);
    const nameIn = (line: string | undefined) => line?.match(/\b(?:skill|b|model)-\d+\b/)?.[0];
    /** 항목 이름과 구분 줄만 순서대로. */
    const listed = () => p.lines().flatMap((l) => (l.includes(HEADING) ? [HEADING] : (nameIn(l) ?? [])));
    const shown = () => listed().filter((n) => n !== HEADING);
    const at = async (index: number) => {
      // 키를 수천 번 누르므로 기본 간격(50ms)으로 기다리지 않는다.
      await vi.waitFor(() => expect(nameIn(p.lines().find((l) => l.startsWith("> ")))).toBe(names[index]), { interval: 2 });
    };
    let selected = 0;
    let before: { first: number; last: number } | undefined;
    let height = 0;
    const check = () => {
      const items = shown();
      const first = names.indexOf(items[0]!);
      const last = first + items.length - 1;
      expect(items).toEqual(names.slice(first, last + 1));
      expect(selected).toBeGreaterThanOrEqual(first);
      expect(selected).toBeLessThanOrEqual(last);
      if (before) {
        const step = selected > before.last ? 1 : selected < before.first ? -1 : 0;
        expect(first, `선택 ${names[selected]}`).toBe(before.first + step);
        expect(last - first).toBe(before.last - before.first);
        expect(p.lines().length).toBe(height);
      }
      before = { first, last };
      height = p.lines().length;
      return { first, last };
    };
    return {
      p,
      listed,
      shown,
      start: async () => {
        await at(0);
        return check();
      },
      /** 한 칸 옮기고 기다린다. 규칙은 보지 않는다. */
      go: async (by: 1 | -1) => {
        selected += by;
        p.press(by === 1 ? DOWN : UP);
        await at(selected);
      },
      check,
      selected: () => selected,
    };
  }

  const picker = (list: SkillPickerEntry[], maxRows: number, columns = 80, spies: { onSelect?: () => void; onToggle?: () => void } = {}) =>
    React.createElement(SkillPicker, {
      skills: list, onSelect: spies.onSelect ?? noop, onCancel: noop, onToggle: spies.onToggle ?? noop, text: TEXT.skillPicker, maxRows, columns,
    });
  const trip = (length: number): (1 | -1)[] => [...Array<1>(length - 1).fill(1), ...Array<-1>(length - 1).fill(-1)];
  /** 규칙 H: 구분 줄은 한 번, 보이는 프로젝트 항목 바로 뒤. */
  const expectHeading = (listed: string[]) => {
    expect(listed.filter((n) => n === HEADING)).toHaveLength(1);
    expect(listed.indexOf(HEADING)).toBe(listed.filter((n) => n.startsWith("skill-")).length);
  };

  const CASES = MIXES.flatMap(([layer, builtin]) =>
    [8, 12].flatMap((maxRows) => [80, 30].map((columns) => [layer, builtin, maxRows, columns] as const)));

  it.each(CASES)("T-2261 S1·S3·S4 프로젝트 %i + 내장 %i, 높이 %i, 폭 %i — ↓·↑ 한 번에 한 항목까지, 높이 그대로, 구분 줄 한 번", async (layer, builtin, maxRows, columns) => {
    const list = mixed(layer, builtin);
    const names = list.map((s) => s.name);
    const w = walker(picker(list, maxRows, columns), names, columns);
    const places = new Set<string>();
    const look = () => {
      const listed = w.listed();
      expect(w.p.lines().length).toBeLessThanOrEqual(maxRows);
      expectHeading(listed);
      const i = listed.indexOf(HEADING);
      places.add(i === 0 ? "앞" : i === listed.length - 1 ? "뒤" : "사이");
    };
    try {
      await w.start();
      look();
      for (const by of trip(names.length)) {
        await w.go(by);
        const { first, last } = w.check();
        look();
        if (w.selected() === names.length - 1) expect(w.p.frame()).toContain(TEXT.skillPicker.more(first, 0));
        if (w.selected() === 0) expect(w.p.frame()).toContain(TEXT.skillPicker.more(0, names.length - 1 - last));
      }
      // 폭 30·높이 8 은 제목이 접혀 항목이 한 줄뿐이라 구분 줄이 항목 사이에 올 수 없다.
      if (layer === 20 && builtin === 20 && columns === 80) expect([...places].sort()).toEqual(["뒤", "사이", "앞"].sort());
    } finally {
      w.p.app.unmount();
    }
  });

  it("T-2261 S2 구분 줄 앞뒤를 오가도 창이 한 항목까지만 움직인다", async () => {
    const list = mixed(20, 20);
    const w = walker(picker(list, 12), list.map((s) => s.name));
    const step = async (by: 1 | -1) => {
      await w.go(by);
      w.check();
    };
    const cross = async (order: (1 | -1)[]) => {
      for (let i = 0; i < 3; i++) for (const by of order) await step(by);
    };
    try {
      await w.start();
      while (w.selected() < 19) await step(1);
      await cross([1, -1]);
      while (w.selected() < 39) await step(1);
      while (w.selected() > 20) await step(-1);
      await cross([-1, 1]);
    } finally {
      w.p.app.unmount();
    }
  });

  it.each([
    ["프로젝트만", picker(mixed(20, 0), 12), mixed(20, 0).map((s) => s.name)],
    ["내장만", picker(mixed(0, 20), 12), mixed(0, 20).map((s) => s.name)],
    [
      "모델",
      React.createElement(ModelPicker, { models: models(30), onSelect: noop, onCancel: noop, text: TEXT.modelPicker, maxRows: 12, columns: 80 }),
      models(30).map((m) => m.model),
    ],
  ])("T-2261 S5 %s — 구분 줄이 없는 피커도 같은 규칙으로 움직인다", async (_label, element, names) => {
    const w = walker(element, names);
    try {
      await w.start();
      for (const by of trip(names.length)) {
        await w.go(by);
        w.check();
        expect(w.p.frame()).not.toContain(HEADING);
      }
    } finally {
      w.p.app.unmount();
    }
  });

  it("T-2261 S6 다 들어가면 구분 줄은 제자리에 있고 '위·아래' 줄이 없다", async () => {
    const list = mixed(3, 3);
    const w = walker(picker(list, 20), list.map((s) => s.name));
    const order = ["skill-0", "skill-1", "skill-2", HEADING, "b-0", "b-1", "b-2"];
    try {
      await w.start();
      for (let i = 0; i < 4; i++) {
        if (i > 0) await w.go(1);
        w.check();
        expect(w.listed()).toEqual(order);
        expect(w.p.frame()).not.toContain(MORE_WORD);
      }
    } finally {
      w.p.app.unmount();
    }
  });

  it.each([[3, 3], [20, 20]])("T-2261 S7 프로젝트 %i + 내장 %i — 높이가 거의 없어도 선택이 보이고, 한 행뿐이면 구분 줄을 뺀다", async (layer, builtin) => {
    const list = mixed(layer, builtin);
    const seen = new Set<boolean>();
    for (let maxRows = 2; maxRows <= 8; maxRows++) {
      const w = walker(picker(list, maxRows), list.map((s) => s.name));
      const look = () => {
        const listed = w.listed();
        const has = listed.includes(HEADING);
        seen.add(has);
        if (has) expectHeading(listed);
        else expect(w.shown()).toHaveLength(1);
      };
      try {
        await w.start();
        look();
        for (const by of trip(list.length)) {
          await w.go(by);
          look();
        }
      } finally {
        w.p.app.unmount();
      }
    }
    expect(seen.size).toBe(2);
  });

  it("T-2261 S8 구분 줄 앞뒤에서 Enter·Space 는 표식이 있는 항목에 닿는다", async () => {
    const list = mixed(20, 20);
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    const w = walker(picker(list, 12, 80, { onSelect, onToggle }), list.map((s) => s.name));
    try {
      await w.start();
      while (w.selected() < 19) await w.go(1);
      w.p.press("\r");
      await vi.waitFor(() => expect(onSelect).toHaveBeenLastCalledWith("skill-19", "active"));
      await w.go(1);
      w.p.press("\r");
      await vi.waitFor(() => expect(onSelect).toHaveBeenLastCalledWith("b-0", "builtin"));
      w.p.press(" ");
      await vi.waitFor(() => expect(onToggle).toHaveBeenCalledExactlyOnceWith("b-0", false));
    } finally {
      w.p.app.unmount();
    }
  });
});

describe("SkillPicker — 사유 줄과 범례까지 높이 안 (T-2377)", () => {
  const UP = "\u001B[A";
  const MARK = "@@END@@";
  const builtins = (n: number, unmet: number): SkillPickerEntry[] =>
    Array.from({ length: n }, (_, i) => ({
      tier: "builtin" as const, name: `b-${i}`, enabled: true, ...(i < unmet ? { unmet: { bins: [], envs: [`KEY_${i}`] } } : {}),
    }));
  /** The picker with a marker under it, so an empty last row of the picker is counted too. */
  const marked = (list: SkillPickerEntry[], maxRows: number | undefined, columns: number) =>
    React.createElement(
      Box,
      { flexDirection: "column" },
      React.createElement(SkillPicker, {
        skills: list, onSelect: noop, onCancel: noop, onToggle: noop, text: TEXT.skillPicker,
        ...(maxRows === undefined ? {} : { maxRows, columns }),
      }),
      React.createElement(Text, null, MARK),
    );
  const above = (lines: string[]) => lines.slice(0, lines.indexOf(MARK));
  const nameOf = (line: string) => line.match(/\[[x -]\] ((?:skill|b)-\d+)|^[> ] ((?:skill|b)-\d+)/)?.slice(1).find(Boolean);

  const CASES = [0, 3, 20].flatMap((unmet) => [0, 20].flatMap((layer) =>
    [12, 24].flatMap((maxRows) => [80, 30].map((columns) => [unmet, layer, maxRows, columns] as const))));

  it.each(CASES)("T-2377 B7 [-] %i개, 활성 %i개, 높이 %i, 폭 %i — 매 프레임 높이 안이고 화면이 흔들리지 않는다", async (unmet, layer, maxRows, columns) => {
    const list = [...skills(layer), ...builtins(20, unmet)];
    const p = mountPicker(marked(list, maxRows, columns), columns);
    let selected = 0;
    let height: number | undefined;
    const check = async () => {
      const name = list[selected]!.name;
      await vi.waitFor(() => expect(nameOf(p.lines().find((l) => l.startsWith("> ")) ?? "")).toBe(name), { interval: 2 });
      const lines = above(p.lines());
      const shown = lines.filter((l) => !l.includes(" — ")).map(nameOf).filter((n) => n !== undefined);
      if (shown.length > 1) expect(lines.length).toBeLessThanOrEqual(maxRows);
      height ??= lines.length;
      expect(lines.length).toBe(height);
      const row = list[selected]!;
      if (row.tier === "builtin" && row.unmet !== undefined) expect(lines.at(-2)).toContain(`${name} — `);
      else if (unmet > 0) expect(lines.slice(-2).map((l) => l.trim())).toEqual(["", ""]);
      const first = list.findIndex((s) => s.name === shown[0]);
      const below = list.length - first - shown.length;
      if (shown.length < list.length) expect(p.frame()).toContain(TEXT.skillPicker.more(first, below));
    };
    try {
      await check();
      for (const by of [...Array<number>(list.length - 1).fill(1), ...Array<number>(list.length - 1).fill(-1)]) {
        selected += by;
        p.press(by === 1 ? DOWN : UP);
        await check();
      }
    } finally {
      p.app.unmount();
    }
  });

  it("T-2377 B8 사유 줄 자리는 정확히 두 줄이고, 그 높이에서 전부 보인다", async () => {
    const rows: number[] = [];
    for (const unmet of [3, 0]) {
      const free = mountPicker(marked(builtins(9, unmet), undefined, 80));
      await vi.waitFor(() => expect(free.frame()).toContain("b-8"));
      const height = above(free.lines()).length;
      free.app.unmount();
      rows.push(height);
      const p = mountPicker(marked(builtins(9, unmet), height, 80));
      try {
        await vi.waitFor(() => expect(p.frame()).toContain("b-8"));
        expect(p.frame()).toContain("b-0");
        expect(p.frame()).toContain(TEXT.skillPicker.legend);
        expect(p.frame()).not.toContain(MORE_WORD);
      } finally {
        p.app.unmount();
      }
    }
    expect(rows[0]! - rows[1]!).toBe(2);
  });

  it.each([
    [0, 7, true], [0, 6, false], [3, 9, true], [3, 8, false],
  ] as const)("T-2377 B10 내장만, [-] %i개, 높이 %i — 범례 %s, 도중에 바뀌지 않는다", async (unmet, maxRows, legend) => {
    const p = mountPicker(marked(builtins(20, unmet), maxRows, 80));
    try {
      let selected = 0;
      for (const by of [0, ...Array<number>(19).fill(1), ...Array<number>(19).fill(-1)]) {
        selected += by;
        if (by !== 0) p.press(by === 1 ? DOWN : UP);
        await vi.waitFor(() => expect(nameOf(p.lines().find((l) => l.startsWith("> ")) ?? "")).toBe(`b-${selected}`), { interval: 2 });
        expect(p.frame()).toContain(TEXT.skillPicker.toggleHint);
        expect(p.frame().includes(TEXT.skillPicker.legend)).toBe(legend);
      }
    } finally {
      p.app.unmount();
    }
  });

  it("T-2382 아주 낮은 화면에서만 사유 자리가 한 줄로 줄고, 그때도 선택 행은 보이며 높이는 그대로다", async () => {
    const list = builtins(20, 3);
    const seen: number[] = [];
    for (let maxRows = 3; maxRows <= 12; maxRows += 1) {
      const p = mountPicker(marked(list, maxRows, 80), 80);
      try {
        await vi.waitFor(() => expect(p.frame()).toContain("b-0 "));
        const lines = above(p.lines());
        const at = lines.findIndex((l) => l.includes("b-0 — "));
        const rows = lines.length - at;
        seen.push(rows);
        if (rows === 2) expect(lines.filter((l) => nameOf(l) !== undefined).length).toBeGreaterThanOrEqual(1);
        else expect(p.frame()).not.toContain(TEXT.skillPicker.legend);
        p.press(DOWN);
        await vi.waitFor(() => expect(nameOf(p.lines().find((l) => l.startsWith("> ")) ?? "")).toBe("b-1"), { interval: 2 });
        expect(above(p.lines())).toHaveLength(lines.length);
      } finally {
        p.app.unmount();
      }
    }
    expect(seen[0]).toBe(1);
    expect(seen.at(-1)).toBe(2);
    expect([...seen].sort()).toEqual(seen);
  });

  /** Active project skills, the first `unmet` of which lack something. */
  const actives = (n: number, unmet: number, description?: string): SkillPickerEntry[] =>
    Array.from({ length: n }, (_, i) => ({
      name: `skill-${i}`, tier: "active" as const, ...(description ? { description } : {}), ...(i < unmet ? { unmet: { bins: [], envs: [`KEY_${i}`] } } : {}),
    }));

  it.each(CASES)("T-2420 P5 조건을 못 채운 활성 %i개, 내장 %i개, 높이 %i, 폭 %i — 매 프레임 높이 안이고 화면이 흔들리지 않는다", async (unmet, bundled, maxRows, columns) => {
    const list = [...actives(20, unmet, "긴 설명 ".repeat(30)), ...builtins(bundled, 0)];
    const p = mountPicker(marked(list, maxRows, columns), columns);
    let selected = 0;
    let height: number | undefined;
    const check = async () => {
      const name = list[selected]!.name;
      await vi.waitFor(() => expect(nameOf(p.lines().find((l) => l.startsWith("> ")) ?? "")).toBe(name), { interval: 2 });
      const lines = above(p.lines());
      const shown = lines.filter((l) => !l.includes(" — ")).map(nameOf).filter((n) => n !== undefined);
      if (shown.length > 1) expect(lines.length).toBeLessThanOrEqual(maxRows);
      height ??= lines.length;
      expect(lines.length).toBe(height);
      if (selected < unmet) expect(lines.at(-2)).toContain(`${name} — `);
      else if (unmet > 0) expect(lines.slice(-2).map((l) => l.trim())).toEqual(["", ""]);
    };
    try {
      await check();
      for (const by of [...Array<number>(list.length - 1).fill(1), ...Array<number>(list.length - 1).fill(-1)]) {
        selected += by;
        p.press(by === 1 ? DOWN : UP);
        await check();
      }
    } finally {
      p.app.unmount();
    }
  });

  it("T-2420 P6 활성 스킬만 있는 아주 낮은 화면에서도 선택 행이 보이고 높이는 그대로다", async () => {
    const seen: number[] = [];
    for (let maxRows = 3; maxRows <= 12; maxRows += 1) {
      const p = mountPicker(marked(actives(20, 3), maxRows, 80), 80);
      try {
        await vi.waitFor(() => expect(p.frame()).toContain("> skill-0 "));
        const lines = above(p.lines());
        seen.push(lines.length - lines.findIndex((l) => l.includes("skill-0 — ")));
        p.press(DOWN);
        await vi.waitFor(() => expect(nameOf(p.lines().find((l) => l.startsWith("> ")) ?? "")).toBe("skill-1"), { interval: 2 });
        expect(above(p.lines())).toHaveLength(lines.length);
      } finally {
        p.app.unmount();
      }
    }
    expect(seen[0]).toBe(1);
    expect(seen.at(-1)).toBe(2);
    expect([...seen].sort()).toEqual(seen);
  });
});
