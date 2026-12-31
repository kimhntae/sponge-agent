import React from "react";
import { render as inkRender, renderToString } from "ink";
import { PassThrough } from "node:stream";
import stringWidth from "string-width";
import { describe, it, expect, vi } from "vitest";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import {
  DESCRIPTION_MAX,
  oneLineDescription,
  SkillPicker,
  type SkillPickerEntry,
} from "../../../../../src/adapters/channels/cli/components/SkillPicker.js";
import { lastScreen } from "../../../../helpers/ink-screen.js";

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
    const last = lastScreen(stdout);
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
    return { app, onSelect, onCancel, frame: last, press: (keys: string) => stdin.write(keys) };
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

describe("SkillPicker — 내장 스킬 행과 Space (T-2234)", () => {
  const DOWN = "\u001B[B";
  const TEXT = cliText("ko").skillPicker;
  const builtin = (name: string, extra: Partial<Extract<SkillPickerEntry, { tier: "builtin" }>> = {}): SkillPickerEntry =>
    ({ tier: "builtin", name, enabled: true, ...extra });
  const mixed: SkillPickerEntry[] = [
    { name: "p-one", tier: "active" },
    { name: "p-two", tier: "pending" },
    builtin("b-on"),
    builtin("b-off", { enabled: false }),
  ];
  const noop = (): void => {};

  type Props = Parameters<typeof SkillPicker>[0];
  function mount(props: Partial<Props> & { skills: SkillPickerEntry[] }) {
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
    stdout.columns = 100;
    stdout.rows = 100;
    stdout.isTTY = true;
    const last = lastScreen(stdout);
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void; ref: () => void; unref: () => void };
    stdin.isTTY = true;
    stdin.setRawMode = noop;
    stdin.ref = noop;
    stdin.unref = noop;
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const onToggle = vi.fn();
    const element = (next: Partial<Props>) =>
      React.createElement(SkillPicker, { onSelect, onCancel, onToggle, text: TEXT, ...props, ...next });
    const app = inkRender(element({}), { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false });
    const press = async (key: string) => {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 30));
    };
    const ready = () => vi.waitFor(() => expect(last()).toContain(props.skills[0]!.name));
    const selected = () => last().split("\n").find((line) => line.startsWith("> ")) ?? "";
    return { app, press, ready, selected, frame: last, rerender: (next: Partial<Props>) => app.rerender(element(next)), onSelect, onCancel, onToggle };
  }

  it("T-2234 P1·P2 켜짐·꺼짐·미충족·덮임 행의 모양 (ko·en), 미충족은 켜짐 상태와 무관하게 [-]", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale).skillPicker;
      const out = renderToString(React.createElement(SkillPicker, {
        skills: [
          builtin("on-skill"),
          builtin("off-skill", { enabled: false }),
          builtin("unmet-on", { unmet: { bins: [], envs: ["NEEDS_KEY"] } }),
          builtin("unmet-off", { enabled: false, unmet: { bins: ["need-bin"], envs: [] } }),
          builtin("shadow-u", { shadowedBy: "user" }),
          builtin("shadow-p", { shadowedBy: "project", enabled: false }),
        ],
        onSelect: noop, onCancel: noop, onToggle: noop, text,
      }), { columns: 120 });
      expect(out).toContain("[x] on-skill");
      expect(out).toContain("[ ] off-skill");
      expect(out).toMatch(/\[-\] unmet-on *$/m);
      expect(out).toMatch(/\[-\] unmet-off *$/m);
      expect(out).not.toContain("NEEDS_KEY");
      expect(out).not.toContain("need-bin");
      expect(out).toContain(`[x] shadow-u   (${text.shadowedShared})`);
      expect(out).toContain(`[ ] shadow-p   (${text.shadowedProject})`);
      if (locale === "en") expect(out).not.toMatch(/[가-힣]/);
    }
  });

  it("T-2234 P3 선택은 구분 줄을 건너뛰고 Enter 는 표식이 있는 행을 고른다", async () => {
    for (const [downs, name] of [[0, "p-one"], [1, "p-two"], [2, "b-on"], [3, "b-off"]] as const) {
      const m = mount({ skills: mixed });
      try {
        await m.ready();
        for (let i = 0; i < downs; i++) await m.press(DOWN);
        expect(m.selected()).toContain(name);
        expect(m.frame().split(TEXT.builtinHeading)).toHaveLength(2);
        expect(m.selected()).not.toContain(TEXT.builtinHeading);
        await m.press("\r");
        expect(m.onSelect).toHaveBeenCalledExactlyOnceWith(name, mixed[downs]!.tier);
      } finally {
        m.app.unmount();
      }
    }
  });

  it.each([true, false])("T-2389 K3 가린 스킬이 조건을 못 갖춰도 Space 는 내장의 스위치를 바꾼다 (켜짐 %s)", async (enabled) => {
    const onToggle = vi.fn();
    const m = mount({ skills: [builtin("weather", { enabled, shadowedBy: "user", shadowUnmet: { bins: ["gh"], envs: [] } })], onToggle });
    try {
      await m.ready();
      await m.press(" ");
      await vi.waitFor(() => expect(onToggle).toHaveBeenCalledExactlyOnceWith("weather", !enabled));
    } finally {
      m.app.unmount();
    }
  });

  it("T-2234 P4·P5·P6 Space 는 바꿀 값을 넘기고, 새 항목이 오기 전에는 표식이 그대로이며 커서가 남는다", async () => {
    const m = mount({ skills: mixed });
    try {
      await m.ready();
      await m.press(DOWN);
      await m.press(DOWN);
      await m.press(" ");
      expect(m.onToggle).toHaveBeenLastCalledWith("b-on", false);
      expect(m.frame()).toContain("[x] b-on");
      await m.press(DOWN);
      await m.press(" ");
      expect(m.onToggle).toHaveBeenLastCalledWith("b-off", true);
      m.rerender({ skills: mixed.map((s) => (s.name === "b-off" ? builtin("b-off") : s)) });
      await vi.waitFor(() => expect(m.frame()).toContain("[x] b-off"));
      expect(m.selected()).toContain("b-off");
      await m.press(" ");
      expect(m.onToggle).toHaveBeenLastCalledWith("b-off", false);
      expect(m.onToggle).toHaveBeenCalledTimes(3);
      expect(m.onSelect).not.toHaveBeenCalled();
      expect(m.onCancel).not.toHaveBeenCalled();
    } finally {
      m.app.unmount();
    }
  });

  it("T-2234 P7 프로젝트 행·초안·미충족 내장 행의 Space 는 아무 일도 하지 않는다", async () => {
    const m = mount({ skills: [...mixed.slice(0, 2), builtin("unmet", { unmet: { bins: [], envs: ["x"] } })] });
    try {
      await m.ready();
      await m.press(" ");
      await m.press(DOWN);
      await m.press(" ");
      await m.press(DOWN);
      expect(m.selected()).toContain("unmet");
      await m.press(" ");
      expect(m.onToggle).not.toHaveBeenCalled();
      expect(m.onSelect).not.toHaveBeenCalled();
      expect(m.onCancel).not.toHaveBeenCalled();
    } finally {
      m.app.unmount();
    }
  });

  it("T-2234 P8 onToggle 없는 목록(/project)에서 Space 는 반응이 없고 Enter 는 고른다", async () => {
    const m = mount({ skills: [builtin("row")], onToggle: undefined, title: "프로젝트" });
    try {
      await m.ready();
      await m.press(" ");
      expect(m.onSelect).not.toHaveBeenCalled();
      expect(m.frame()).not.toContain(TEXT.toggleHint);
      await m.press("\r");
      expect(m.onSelect).toHaveBeenCalledExactlyOnceWith("row", "builtin");
    } finally {
      m.app.unmount();
    }
  });

  it("T-2234 P9 내장 행이 없으면 구분 줄·안내·체크박스가 없고, 내장만 있으면 안내는 있고 구분 줄은 없다", () => {
    const draw = (skills: SkillPickerEntry[]) =>
      renderToString(React.createElement(SkillPicker, { skills, onSelect: noop, onCancel: noop, onToggle: noop, text: TEXT }), { columns: 100 });
    const layerOnly = draw(mixed.slice(0, 2));
    expect(layerOnly).not.toContain(TEXT.builtinHeading);
    expect(layerOnly).not.toContain(TEXT.toggleHint);
    expect(layerOnly).not.toMatch(/\[[x -]\]/);
    const builtinOnly = draw(mixed.slice(2));
    expect(builtinOnly).toContain(TEXT.toggleHint);
    expect(builtinOnly).not.toContain(TEXT.builtinHeading);
  });

  it("T-2234 P10 isActive=false 면 Space 를 받지 않는다", async () => {
    const m = mount({ skills: [builtin("row")], isActive: false });
    try {
      await m.ready();
      await m.press(" ");
      expect(m.onToggle).not.toHaveBeenCalled();
    } finally {
      m.app.unmount();
    }
  });
});

const envs = (...names: string[]) => ({ bins: [] as string[], envs: names });
const item = (name: string, extra: Partial<Extract<SkillPickerEntry, { tier: "builtin" }>> = {}): SkillPickerEntry =>
  ({ tier: "builtin", name, enabled: true, ...extra });
const draw = (
  skills: SkillPickerEntry[],
  columns = 120,
  { locale = "ko", toggles = true, title }: { locale?: "ko" | "en"; toggles?: boolean; title?: string } = {},
) =>
  renderToString(React.createElement(SkillPicker, {
    skills, onSelect: vi.fn(), onCancel: vi.fn(), ...(toggles ? { onToggle: vi.fn() } : {}), text: cliText(locale).skillPicker,
    ...(title === undefined ? {} : { title }),
    columns,
  }), { columns }).split("\n");
const count = (lines: string[], part: string) => lines.join("\n").split(part).length - 1;

describe("SkillPicker — 내장 스킬의 설명·범례·사유 줄 (T-2377)", () => {
  const KO = cliText("ko").skillPicker;

  it("T-2377 B1 내장 행은 카탈로그 문구, 사용자 스킬 행은 그대로, 카탈로그에 없으면 설명 첫 줄", () => {
    const out = draw([
      { name: "weather", tier: "active", description: "내 날씨" },
      item("weather", { description: "Get the current weather" }),
      item("mine", { description: "첫 줄\n둘째 줄" }),
    ]).join("\n");
    expect(out).toContain(KO.builtinDescriptions.weather);
    expect(out).toContain("내 날씨");
    expect(out).not.toContain("Get the current weather");
    expect(out).toContain("첫 줄");
    expect(out).not.toContain("둘째 줄");
  });

  it.each(["ko", "en"] as const)("T-2377 B2 설명은 한 칸에서 시작하고 행에는 사유가 없다 (%s)", (locale) => {
    const text = cliText(locale).skillPicker;
    const lines = draw([
      item("weather"),
      item("github", { shadowedBy: "user" }),
      item("document-to-action-items", { unmet: envs("SOME_KEY") }),
      item("notion", { shadowedBy: "project", unmet: envs("NOTION_API_KEY") }),
    ], 200, { locale });
    const tail = (name: string, start: string) => lines.find((l) => l.includes(`] ${name} `))!.indexOf(start);
    const at = [
      tail("weather", text.builtinDescriptions.weather),
      tail("github", "("),
      tail("document-to-action-items", text.builtinDescriptions["document-to-action-items"]),
      tail("notion", "("),
    ];
    expect(new Set(at).size).toBe(1);
    expect(at[0]).toBeGreaterThan(0);
    const out = lines.join("\n");
    expect(out.indexOf(text.shadowedShared)).toBeLessThan(out.indexOf(text.builtinDescriptions.github));
    for (const gone of ["⚠", "켜도 쓰이지 않음", "↳", "SOME_KEY", "NOTION_API_KEY"]) expect(out).not.toContain(gone);
  });

  it("T-2377 B3 커서가 [-] 행이면 목록 아래 두 줄이 사유를 말하고, 좁으면 접고 넘치면 둘째 줄 끝이 잘린다", () => {
    const vars = envs("GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "GOOGLE_CALENDAR_REFRESH_TOKEN");
    const list = [item("long", { unmet: vars, description: "d".repeat(200) })];
    const wide = draw(list, 200);
    expect(wide.slice(-2)).toEqual([`  long — 설정 필요: 환경 변수 ${vars.envs.join(", ")} 가 없어 지금은 쓰이지 않습니다.`, ""]);
    for (const columns of [80, 40]) {
      const lines = draw(list, columns);
      expect(lines.at(-2)).toMatch(/^ {2}long — .*[^…]$/);
      expect(lines.at(-3)).toMatch(/^> \[-\] long .*…$/);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
    }
    expect(draw(list, 40).at(-1)).toMatch(/…$/);
  });

  it.each(["ko", "en"] as const)("T-2382 80칸에서 환경 변수 셋의 이름이 두 줄 안에 다 보인다 (%s)", (locale) => {
    const names = ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "GOOGLE_CALENDAR_REFRESH_TOKEN"];
    const lines = draw([item("calendar", { unmet: envs(...names) })], 80, { locale });
    const detail = lines.slice(-2).join("\n");
    expect(lines.at(-2)).toMatch(/^ {2}calendar — /);
    for (const name of names) expect(detail).toContain(name);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(80);
  });

  it("T-2377 B4 범례는 구분 줄 옆, 구분 줄이 없으면 Space 안내 아래, /project 와 활성 행만 있을 때는 없다", () => {
    const both = draw([{ name: "mine", tier: "active" }, item("weather")]);
    expect(count(both, KO.legend)).toBe(1);
    expect(both).toContain(`  ${KO.builtinHeading}   ${KO.legend}`);
    const only = draw([item("weather")]);
    expect(count(only, KO.legend)).toBe(1);
    expect(only[only.indexOf(KO.toggleHint) + 1]).toBe(KO.legend);
    expect(count(draw([item("weather")], 120, { toggles: false }), KO.legend)).toBe(0);
    expect(count(draw([{ name: "mine", tier: "active" }]), KO.legend)).toBe(0);
  });

  it.each(["ko", "en"] as const)("T-2377 B5 80칸에서 범례는 한 줄 안에 있다 (%s)", (locale) => {
    const text = cliText(locale).skillPicker;
    for (const list of [[{ name: "mine", tier: "active" as const }, item("weather")], [item("weather")]]) {
      const lines = draw(list, 80, { locale });
      expect(lines.filter((l) => l.includes(text.legend))).toHaveLength(1);
      if (locale === "en") expect(lines.join("\n")).not.toMatch(/[가-힣]/);
    }
  });

  it.each(["ko", "en"] as const)("T-2377 B6 구분 줄 옆에 안 들어가는 폭이면 범례가 안내 아래로 간다 (%s)", (locale) => {
    const text = cliText(locale).skillPicker;
    const list: SkillPickerEntry[] = [{ name: "mine", tier: "active" }, item("weather")];
    // A short title, so that only the legend's place can change the number of lines.
    const wide = draw(list, 120, { locale, title: "T" });
    const width = stringWidth(wide.find((l) => l.includes(text.legend))!);
    const fits = draw(list, width, { locale, title: "T" });
    expect(fits.find((l) => l.includes(text.legend))).toContain(text.builtinHeading);
    expect(fits).toHaveLength(wide.length);
    const narrow = draw(list, width - 1, { locale, title: "T" });
    expect(count(narrow, text.legend)).toBe(1);
    expect(narrow.find((l) => l.includes(text.builtinHeading))).not.toContain(text.legend);
    expect(narrow[narrow.findIndex((l) => l.includes(text.toggleHint)) + 1]).toBe(text.legend);
  });
});

describe("SkillPicker — 조건이 안 맞는 스킬에 가려진 내장 스킬 (T-2389)", () => {
  it.each(["ko", "en"] as const)("K1 상자는 스위치 그대로이고 가려졌지만 쓰이지 않는다고 말한다 (%s)", (locale) => {
    const text = cliText(locale).skillPicker;
    const lines = draw([
      item("first"),
      item("shared", { shadowedBy: "user", shadowUnmet: envs("KEY") }),
      item("project", { shadowedBy: "project", shadowUnmet: envs("KEY"), enabled: false }),
    ], 200, { locale });
    const out = lines.join("\n");
    expect(out).toContain(`[x] shared   (${text.shadowedSharedUnmet})`);
    expect(out).toContain(`[ ] project  (${text.shadowedProjectUnmet})`);
    expect(out).not.toContain(text.shadowedShared);
    expect(out).not.toContain(text.shadowedProject);
    expect(out).not.toContain("KEY");
    if (locale === "en") expect(out).not.toMatch(/[가-힣]/);
    else expect(out).not.toContain("대신 쓰임");
  });

  it("K2·K4 사유 줄은 가린 스킬이 못 갖춘 것만 말한다", () => {
    const shadow = { shadowedBy: "user" as const, shadowUnmet: { bins: ["gh"], envs: [] } };
    expect(draw([item("weather", shadow)]).at(-2)).toBe("  weather — 설정 필요: 실행 파일 gh 가 없어 지금은 쓰이지 않습니다.");
    const both = draw([item("weather", { ...shadow, unmet: envs("KEY") })]);
    expect(both.join("\n")).toContain("> [-] weather");
    expect(both.at(-2)).toContain("gh");
    expect(both.join("\n")).not.toContain("KEY");
  });
});

describe("SkillPicker — 조건을 못 채운 프로젝트 스킬 (T-2420)", () => {
  const unmet = { bins: ["gh"], envs: [] };
  const list: SkillPickerEntry[] = [
    { name: "bad", tier: "active", description: "설명", unmet },
    { name: "ok", tier: "active" },
    { name: "draft", tier: "pending" },
  ];

  it.each(["ko", "en"] as const)("T-2420 P1 그 행에만 표식이 있고 행에는 없는 이름이 없다 (%s)", (locale) => {
    const text = cliText(locale).skillPicker;
    const lines = draw(list.map((s) => (s.name === "bad" ? { ...s, description: "about" } as SkillPickerEntry : s)), 120, { locale });
    const row = lines.find((l) => l.startsWith("> bad")) ?? "";
    expect(row).toBe(`> bad ${text.projectUnmetMark}  about`);
    expect(count(lines, text.projectUnmetMark)).toBe(1);
    expect(text.projectUnmetMark).not.toBe(text.approvalMark);
    if (locale === "ko") expect(text.projectUnmetMark).toBe("⚠ 설정 필요");
    else expect(lines.join("\n")).not.toMatch(/[ㄱ-힝]/);
  });

  it("T-2420 P2·P4 사유는 커서가 그 행일 때만 목록 아래에 나오고, Enter 는 고르며 Space 는 아무 일도 없다", async () => {
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
    Object.assign(stdout, { columns: 100, rows: 100, isTTY: true });
    const last = lastScreen(stdout);
    const noop = (): void => {};
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
    const onSelect = vi.fn();
    const onToggle = vi.fn();
    const app = inkRender(
      React.createElement(SkillPicker, { skills: list, onSelect, onCancel: noop, onToggle, text: cliText("ko").skillPicker }),
      { stdout: stdout as never, stdin: stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false },
    );
    const reason = "bad — 설정 필요: 실행 파일 gh 가 없어 지금은 쓰이지 않습니다.";
    try {
      await vi.waitFor(() => expect(last()).toContain(reason));
      stdin.write(" ");
      // Two keys in one chunk read as one paste, so the first is let through before the next.
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.write("\r");
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("bad", "active"));
      expect(onToggle).not.toHaveBeenCalled();
      stdin.write("\u001B[B");
      await vi.waitFor(() => expect(last()).toContain("> ok"));
      expect(last()).not.toContain(reason);
    } finally {
      app.unmount();
    }
  });

  it("T-2420 P7 조건이 다 맞는 목록에는 표식도 사유 자리도 없다", () => {
    const plain = list.slice(1);
    const lines = draw(plain);
    expect(count(lines, "⚠")).toBe(0);
    expect(draw([{ name: "bad", tier: "active", unmet }, ...plain]).length - lines.length).toBe(3); // the row and two reason rows
  });
});
