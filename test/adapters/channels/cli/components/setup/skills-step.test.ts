/**
 * T-2235 S1~S8 — the skills step of setup: checkboxes over the bundled skills, what each one lacks, and the caution
 * for `web-access`.
 */
import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render, renderToString } from "ink";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import { cliText } from "../../../../../../src/adapters/channels/cli/cli-text.js";
import { SkillPicker } from "../../../../../../src/adapters/channels/cli/components/SkillPicker.js";
import { builtinPickerEntry } from "../../../../../../src/entrypoints/cli/skill-command.js";
import { SkillsStep } from "../../../../../../src/adapters/channels/cli/components/setup/SkillsStep.js";
import { WizardStepHeader } from "../../../../../../src/adapters/channels/cli/components/setup/WizardStepHeader.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { BuiltinSkillItem } from "../../../../../../src/contracts/skills/builtin-admin.js";
import { HANGUL } from "../../../../../helpers/copy-leaves.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const noop = () => {};
const UP = "\u001B[A";
const DOWN = "\u001B[B";
const ko = setupText("ko");

const item = (name: string, over: Partial<BuiltinSkillItem> = {}): BuiltinSkillItem => ({
  name,
  enabled: true,
  missingBins: [],
  missingEnvs: [],
  ...over,
});

const SKILLS = [
  item("github", { missingBins: ["gh"], missingEnvs: ["GH_TOKEN"] }),
  item("weather", { enabled: false }),
  item("web-access", { shadowedBy: "user" }),
];

function fakeTerminal(columns = 120) {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = columns;
  stdout.rows = 60;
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
  return { stdout, stdin, frame: () => stripVTControlCharacters(last()), press: (keys: string) => stdin.write(keys) };
}

function start(skills: readonly BuiltinSkillItem[] = SKILLS, columns?: number) {
  const terminal = fakeTerminal(columns);
  const onNext = vi.fn();
  const onPrev = vi.fn();
  const onToggle = vi.fn();
  /** Holds the switches the way the wizard does, so a toggle shows on screen. */
  function Host() {
    const [switches, setSwitches] = React.useState<Record<string, boolean>>({});
    return React.createElement(SkillsStep, {
      listing: { kind: "ready", skills },
      switches,
      onToggle: (name: string, saved: boolean) => {
        onToggle(name, saved);
        setSwitches((all) => ({ ...all, [name]: !(all[name] ?? saved) }));
      },
      onNext,
      onPrev,
      text: ko.skills,
      columns: columns ?? 120,
    });
  }
  const app = render(React.createElement(Host), {
    stdout: terminal.stdout as never, stdin: terminal.stdin as never, debug: true, exitOnCtrlC: false, patchConsole: false,
  });
  const shows = (text: string) => vi.waitFor(() => expect(terminal.frame()).toContain(text));
  return { ...terminal, app, onNext, onPrev, onToggle, shows };
}

describe("T-2235 스킬 선택 화면", () => {
  it("T-2235 S1·S4 조건이 맞으면 켜짐·꺼짐이 그대로, 미충족은 [-] 와 사유이고 Space 가 듣지 않는다", async () => {
    const unmet = [
      item("github", { missingBins: ["gh"] }),
      item("notion", { missingEnvs: ["NOTION_TOKEN"], enabled: false }),
      item("weather", { enabled: false }),
      item("calendar"),
    ];
    const t = start(unmet);
    await t.shows("> [-] github");
    expect(t.frame()).toContain("github — 설정 필요: 실행 파일 gh 가 없어");
    expect(t.frame()).toMatch(/\[-\] notion /);
    expect(t.frame()).toContain("[ ] weather");
    expect(t.frame()).toContain("[x] calendar");
    t.press(" ");
    t.press(DOWN);
    await t.shows("> [-] notion");
    expect(t.frame()).toContain("notion — 설정 필요: 환경 변수 NOTION_TOKEN 가 없어");
    t.press(" ");
    t.press(DOWN);
    await t.shows("> [ ] weather");
    expect(t.onToggle).not.toHaveBeenCalled();
    t.press(" ");
    await t.shows("> [x] weather");
    expect(t.onToggle).toHaveBeenCalledWith("weather", false);
    t.app.unmount();
  });

  it("T-2235 S2·S7 커서 줄만 바뀌고 목록 밖으로 나가지 않으며, 덮인 스킬은 설명 앞에 알린다", async () => {
    const t = start([item("github"), item("weather", { shadowedBy: "project" }), item("web-access", { shadowedBy: "user", enabled: false })]);
    await t.shows("> [x] github");
    expect(t.frame()).toContain(`[x] weather     (${ko.skills.shadowedProject})`);
    expect(t.frame()).toContain(`[ ] web-access  (${ko.skills.shadowedShared})`);
    t.press(UP);
    t.press(DOWN);
    await t.shows("> [x] weather");
    t.press(DOWN);
    await t.shows("> [ ] web-access");
    t.press(DOWN);
    t.press(UP);
    await t.shows("> [x] weather");
    expect(t.onToggle).not.toHaveBeenCalled();
    t.press(" ");
    await t.shows("> [ ] weather");
    t.app.unmount();
  });

  it("T-2235 S3 Enter 는 다음, Esc 는 이전이고 토글하지 않는다", async () => {
    const t = start();
    await t.shows("> [-] github");
    t.press("\r");
    await vi.waitFor(() => expect(t.onNext).toHaveBeenCalledTimes(1));
    t.press("\u001B");
    await vi.waitFor(() => expect(t.onPrev).toHaveBeenCalledTimes(1));
    expect(t.onToggle).not.toHaveBeenCalled();
    t.app.unmount();
  });

  it("T-2235 S5·S6 web-access 를 끄면 경고하고 켜면 사라진다 — 다른 스킬에는 없다", async () => {
    const t = start([item("weather"), item("web-access")]);
    const caution = "이 스킬에 적혀 있습니다";
    await t.shows("> [x] weather");
    t.press(" ");
    await t.shows("> [ ] weather");
    expect(t.frame()).not.toContain(caution);
    t.press(DOWN);
    await t.shows("> [x] web-access");
    t.press(" ");
    await t.shows(caution);
    t.press(" ");
    await vi.waitFor(() => expect(t.frame()).not.toContain(caution));
    t.app.unmount();
  });

  it("T-2235 S8 영어 화면에 한글이 없고, 머리줄은 5/8 이며, 힌트가 판정 기준을 말한다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = setupText(locale);
      const out = renderToString(
        React.createElement(SkillsStep, {
          listing: { kind: "ready", skills: SKILLS },
          switches: { "web-access": false },
          onToggle: noop,
          onNext: noop,
          onPrev: noop,
          text: text.skills,
          columns: 100,
        }),
        { columns: 100 },
      );
      if (locale === "en") expect(HANGUL.test(out)).toBe(false);
      const header = renderToString(React.createElement(WizardStepHeader, { step: "skills", text: text.stepTitle, tagline: text.tagline }), { columns: 100 });
      expect(header).toContain(`[5/8] ${text.stepTitle.skills}`);
    }
    expect(ko.skills.hint).toContain("이 셸 기준");
    expect(setupText("en").skills.hint).toContain("shell running setup");
  });
});

describe("T-2377 셋업의 내장 스킬 행과 사유 줄", () => {
  const NINE = [
    "calendar", "document-to-action-items", "github", "naver-local-search", "notion", "obsidian", "weather", "web-access",
    "weekly-review-planning",
  ];
  const nine = NINE.map((name) =>
    name === "github" ? item(name, { missingBins: ["gh"], missingEnvs: ["GH_TOKEN"] })
      : name === "notion" ? item(name, { missingEnvs: ["NOTION_API_KEY"] })
        : item(name));
  const still = (skills: readonly BuiltinSkillItem[], columns: number, locale: "ko" | "en" = "ko") =>
    renderToString(React.createElement(SkillsStep, {
      listing: { kind: "ready", skills }, switches: {}, onToggle: noop, onNext: noop, onPrev: noop, text: setupText(locale).skills, columns,
    }), { columns }).split("\n");
  const rows = (lines: string[]) => lines.filter((l) => /^[> ] \[[x -]\] /.test(l));

  it("T-2377 C1 카탈로그 문구, 없으면 설명 첫 줄, 둘 다 없으면 이름만", () => {
    const [a, b, c] = rows(still([item("weather"), item("mine", { description: "첫 줄\n둘째" }), item("bare")], 120));
    expect(a).toContain(ko.skills.descriptions.weather);
    expect(b).toMatch(/mine +첫 줄$/);
    expect(c).toMatch(/\[x\] bare$/);
  });

  it.each([120, 80, 40])("T-2377 C2 폭 %i — 행은 늘 한 줄이고 사유는 커서가 있는 [-] 행의 것만 아래에 나온다", async (columns) => {
    const t = start(nine, columns);
    await t.shows("> [x] calendar");
    const height = t.frame().split("\n").length;
    for (const [index, name] of NINE.entries()) {
      if (index > 0) t.press(DOWN);
      await vi.waitFor(() => expect(t.frame()).toMatch(new RegExp(`> \\[[x -]\\] ${name.slice(0, 20)}`)));
      const lines = t.frame().split("\n");
      expect(rows(lines)).toHaveLength(9);
      expect(lines).toHaveLength(height);
      expect(rows(lines).join("\n")).not.toMatch(/GH_TOKEN|NOTION_API_KEY/);
      for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
      const last = lines.findIndex((l) => l.includes("] weekly-review-planning"));
      const [under, second] = [lines[last + 1]!.trim(), lines[last + 2]!.trim()];
      if (name === "github") expect(under).toMatch(/^github — 설정 필요: 실행 파일 gh/);
      else if (name === "notion") expect(under).toMatch(/^notion — 설정 필요: 환경 변수/);
      else expect([under, second]).toEqual(["", ""]);
      if (columns === 120 && name === "github") expect(`${under} ${second}`).toContain("실행 파일 gh, 환경 변수 GH_TOKEN");
    }
    t.app.unmount();
  });

  it.each([80, 40])("T-2377 C3 폭 %i — 긴 설명은 잘리고 줄이 늘지 않는다", (columns) => {
    for (const over of [{}, { missingEnvs: ["KEY"] }]) {
      const long = still([item("mine", { ...over, description: "d".repeat(200) })], columns);
      expect(long).toHaveLength(still([item("mine", over)], columns).length);
      expect(rows(long)[0]).toMatch(/…$/);
    }
  });

  it.each(["ko", "en"] as const)("T-2377 C4 80칸에서 범례는 힌트 다음 줄에 한 줄로 있다 (%s)", (locale) => {
    const text = setupText(locale).skills;
    const unmet = still([item("notion", { missingEnvs: ["K"] })], 80, locale);
    const met = still([item("notion")], 80, locale);
    for (const lines of [unmet, met]) {
      const at = lines.indexOf(text.legend);
      expect(at).toBeGreaterThan(0);
      expect(lines.slice(0, at).join(" ").replace(/\s+/g, "")).toContain(text.hint.replace(/\s+/g, ""));
    }
    expect(unmet).toHaveLength(met.length + 2);
  });

  it.each([80, 40])("T-2382 폭 %i — 셋업도 피커와 같은 두 줄로 접고 자른다", (columns) => {
    const list = [item("calendar", { missingEnvs: ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "GOOGLE_CALENDAR_REFRESH_TOKEN"] })];
    const picker = renderToString(React.createElement(SkillPicker, {
      skills: list.map((s) => builtinPickerEntry(s)), onSelect: noop, onCancel: noop, onToggle: noop, text: cliText("ko").skillPicker,
      columns,
    }), { columns }).split("\n");
    const setup = still(list, columns);
    const detail = (lines: string[]) => lines.slice(lines.findIndex((l) => l.includes("calendar — ")), lines.findIndex((l) => l.includes("calendar — ")) + 2);
    expect(detail(setup)).toEqual(detail(picker));
    if (columns === 80) for (const name of list[0]!.missingEnvs) expect(detail(setup).join("\n")).toContain(name);
    else expect(detail(setup)[1]).toMatch(/…$/);
  });

  it("T-2377 C5 셋업과 피커의 내장 행·사유 줄은 글자가 같다", () => {
    const list = [item("notion", { missingEnvs: ["NOTION_API_KEY"] }), item("weather", { shadowedBy: "user" })];
    const picker = renderToString(React.createElement(SkillPicker, {
      skills: list.map((s) => builtinPickerEntry(s)), onSelect: noop, onCancel: noop, onToggle: noop, text: cliText("ko").skillPicker,
    }), { columns: 120 }).split("\n");
    const same = (lines: string[]) => lines.filter((l) => /\[[x -]\] \S|— 설정 필요:/.test(l) && !l.includes(ko.skills.legend)).map((l) => l.replace(/^[> ]+/, ""));
    expect(same(picker)).toHaveLength(3);
    expect(same(still(list, 120))).toEqual(same(picker));
  });

  const GH = { missingBins: ["gh"], missingEnvs: [] };

  it("T-2389 K1~K4 가린 스킬이 조건을 못 갖췄으면 그렇게 말하고, Space 는 내장 자신의 조건만 따른다", async () => {
    const t = start([
      item("weather", { shadowedBy: "user", shadowUnmet: GH }),
      item("notion", { shadowedBy: "user", shadowUnmet: GH, missingEnvs: ["KEY"] }),
      item("github"),
    ]);
    await t.shows(`> [x] weather  (${ko.skills.shadowedSharedUnmet})`);
    expect(t.frame()).toContain("weather — 설정 필요: 실행 파일 gh 가 없어");
    t.press(" ");
    await t.shows("> [ ] weather");
    expect(t.onToggle).toHaveBeenCalledExactlyOnceWith("weather", true);
    t.press(DOWN);
    await t.shows("> [-] notion");
    expect(t.frame()).toContain("notion — 설정 필요: 실행 파일 gh 가 없어");
    expect(t.frame()).not.toContain("KEY");
    t.press(" ");
    t.press(DOWN);
    await t.shows("> [x] github");
    expect(t.frame()).not.toContain("설정 필요: 실행 파일");
    expect(t.onToggle).toHaveBeenCalledTimes(1);
    t.app.unmount();
  });

  it.each([120, 80, 40])("T-2389 K5 셋업과 피커의 글자가 같고 행은 한 줄이다 (폭 %i)", (columns) => {
    const list = [
      item("weather", { shadowedBy: "user", shadowUnmet: GH }),
      item("notion", { shadowedBy: "project", shadowUnmet: GH, enabled: false }),
      item("github", { shadowedBy: "user", shadowUnmet: GH, missingEnvs: ["KEY"] }),
    ];
    const picker = renderToString(React.createElement(SkillPicker, {
      skills: list.map((s) => builtinPickerEntry(s)), onSelect: noop, onCancel: noop, onToggle: noop, text: cliText("ko").skillPicker, columns,
    }), { columns }).split("\n");
    const setup = still(list, columns);
    const same = (lines: string[]) => {
      const at = lines.findIndex((l) => l.startsWith("> ["));
      return lines.slice(at, at + list.length + 2).map((l) => l.trimEnd());
    };
    expect(same(picker)[0]).toContain("[x] weather");
    expect(same(picker)[list.length]).toContain("weather — 설정 필요");
    expect(same(setup)).toEqual(same(picker));
    for (const line of [...setup, ...picker]) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
  });
});
