/**
 * 점검 선택 창의 선택지·키·안내 — T-1777 (run 20261130_cron-precheck-picker design §5 PK-1~PK-14).
 * 어느 줄을 골라도 예약이 저장되는 창이라 Esc 를 쓰지 않고 `1`·`2` 로 고르며, 처음 커서는 점검하는 줄이다.
 * 다른 창의 안내와 키 동작은 그대로다. KH-4~KH-6 은 T-1772 의 케이스를 이어받았다.
 * F-D1~F-D4 는 T-1774 (run 20261207_t1774-check-picker-visible-prefix §5): 안 들어가는 지시도 앞부분은 보인다.
 */
import React from "react";
import { render as inkRender, renderToString } from "ink";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { buildConfirmOptions, ConfirmDialog, ENTER_GUARD_MS } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { parsePermissionChallengeParams, type PermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";

const LANGS = ["ko", "en"] as const;
const WIDE = ["once", "session", "persistent"];
const ESC = "\u001B";
const ENTER = "\r";
const DOWN = "\u001B[B";
const UP = "\u001B[A";

const cron = (extra: { action?: "update"; prompt?: string } = {}): Record<string, unknown> => ({
  command: "Register?",
  kind: "cron",
  toolName: extra.action ? "cron_update" : "cron_create",
  mode: "write",
  scopes: WIDE,
  cron: { project: "p", schedule: "0 9 * * *", prompt: "hi", purpose: "skip-dry-run", ...extra },
});

const PICKERS = { register: cron(), update: cron({ action: "update" }) };

const OTHERS: Record<string, Record<string, unknown>> = {
  path: { command: "", kind: "path", toolName: "read_file", mode: "read", scopes: WIDE, paths: [{ path: "/tmp/a", mode: "read" }] },
  bash: { command: "cat /tmp/a", kind: "bash", toolName: "bash", mode: "read", scopes: WIDE, paths: [{ path: "/tmp/a", mode: "read" }] },
  profile: { command: "USER.md: add", kind: "profile", toolName: "user_profile", mode: "write", scopes: WIDE, change: { add: "- x" } },
  rollback: {
    command: "Roll back?",
    kind: "rollback",
    toolName: "rollback",
    mode: "write",
    scopes: WIDE,
    rollback: { project: "p", file: "AGENTS.md", sources: ["web_fetch"], lines: ["x"], changedSince: false },
  },
  projectCreate: { command: "Create?", kind: "project", toolName: "project_create", mode: "write", scopes: WIDE, project: { action: "create", name: "s" } },
  projectDelete: { command: "Delete?", kind: "project", toolName: "project_delete", mode: "delete", scopes: WIDE, project: { action: "delete", name: "s" } },
  browser: {
    command: "Open?",
    kind: "browser",
    toolName: "browser_open",
    mode: "read",
    scopes: WIDE,
    browser: { site: "a.example.com", window: "anonymous", domain: "example.com" },
  },
  browserAction: {
    command: "Press?",
    kind: "browser-action",
    toolName: "browser_click",
    mode: "write",
    scopes: WIDE,
    browserAction: { site: "a.example.com", action: "click", element: { kind: "button", label: "OK" } },
  },
  plain: { command: "rm x", scopes: WIDE },
  cronWithoutPurpose: { command: "Register?", kind: "cron", scopes: WIDE },
};

const draw = (challenge: PermissionChallengeParams, text: ReturnType<typeof cliText>["confirm"], fit: { maxRows?: number; columns?: number } = {}) =>
  renderToString(React.createElement(ConfirmDialog, { challenge, onSelect: vi.fn(), text, ...fit }), {
    columns: fit.columns ?? 200,
  });

const occurrences = (out: string, part: string): number => out.split(part).length - 1;

/** Mounts a dialog on a fake stdin so that keys can be pressed. */
function live(element: React.ReactElement) {
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void; ref: () => void; unref: () => void };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  // `rows` too: without it Ink asks the machine for the terminal size on every frame, over a second a mount.
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 120;
  stdout.rows = 40;
  // In debug mode each write is a whole frame, so the last chunk is what the screen shows now.
  let last = "";
  stdout.on("data", (chunk: Buffer) => {
    last = chunk.toString();
  });
  const app = inkRender(element, { stdin: stdin as never, stdout: stdout as never, patchConsole: false, debug: true });
  return { app, press: (key: string) => stdin.write(key), frame: () => last };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits out the guard of a just-opened dialog (T-1159), in real time — no fake timers in the shared worker. */
const pastGuard = () => sleep(ENTER_GUARD_MS + 100);
/** How long a key that should do nothing is watched for. */
const QUIET_MS = 200;

const ko = cliText("ko").confirm;
const labelsOf = (raw: Record<string, unknown>) => {
  const [deny, once] = buildConfirmOptions(parsePermissionChallengeParams(raw), ko);
  return { first: `1. ${deny?.label}`, second: `2. ${once?.label}` };
};

type Picker = ReturnType<typeof live> & { onSelect: ReturnType<typeof vi.fn>; first: string; second: string };

/** Mounts the pre-check window, waits for it to be drawn, runs `body` and unmounts. */
async function withPicker(raw: Record<string, unknown>, body: (picker: Picker) => Promise<void>): Promise<void> {
  const onSelect = vi.fn();
  const window = live(React.createElement(ConfirmDialog, { challenge: parsePermissionChallengeParams(raw), onSelect, text: ko }));
  const labels = labelsOf(raw);
  try {
    await vi.waitFor(() => expect(window.frame()).toContain(`▶ ${labels.first}`));
    await body({ ...window, onSelect, ...labels });
  } finally {
    window.app.unmount();
  }
}

describe("T-1777 점검 선택 창", () => {
  const EXPECTED = {
    ko: {
      skipDryRunTitle: "예약을 등록합니다. 사전 점검은 어떻게 할까요? — p",
      skipDryRunUpdateTitle: "예약을 고칩니다. 사전 점검은 어떻게 할까요? — p",
      skipDryRunDeny: "점검하고 등록",
      skipDryRunOnce: "점검 없이 등록",
      skipDryRunUpdateDeny: "점검하고 고치기",
      skipDryRunUpdateOnce: "점검 없이 고치기",
      skipDryRunKeys: "↑↓ 선택  Enter 확인  1·2 바로 선택",
      skipDryRunNote:
        "점검은 지시가 읽는 파일과 웹을 실제로 읽어 막히는 도구를 미리 찾습니다. 점검 없이 등록하면 실행 때 막히는 도구를 미리 알 수 없고, 그 책임은 사용자에게 있습니다.",
    },
    en: {
      skipDryRunTitle: "Registering this schedule. What about the pre-check? — p",
      skipDryRunUpdateTitle: "Changing this schedule. What about the pre-check? — p",
      skipDryRunDeny: "Run the pre-check, then register",
      skipDryRunOnce: "Register without the pre-check",
      skipDryRunUpdateDeny: "Run the pre-check, then change",
      skipDryRunUpdateOnce: "Change without the pre-check",
      skipDryRunKeys: "↑↓ select  Enter confirm  1·2 pick directly",
      skipDryRunNote:
        "The pre-check really reads the files and web pages the instruction reads, to find tools that would be blocked. Without it you cannot know in advance what gets blocked at run time, and that responsibility is yours.",
    },
  } as const;

  it.each(LANGS)("PK-1 %s: 문구 값 — 어느 이름에도 Esc 가 없다", (lang) => {
    const text = cliText(lang).confirm;
    const shown = {
      skipDryRunTitle: text.skipDryRunTitle("p"),
      skipDryRunUpdateTitle: text.skipDryRunUpdateTitle("p"),
      skipDryRunDeny: text.skipDryRunDeny,
      skipDryRunOnce: text.skipDryRunOnce,
      skipDryRunUpdateDeny: text.skipDryRunUpdateDeny,
      skipDryRunUpdateOnce: text.skipDryRunUpdateOnce,
      skipDryRunKeys: text.skipDryRunKeys,
      skipDryRunNote: text.skipDryRunNote,
    };
    expect(shown).toEqual(EXPECTED[lang]);
    for (const value of Object.values(shown)) expect(value.toLowerCase()).not.toContain("esc");
    if (lang === "en") for (const value of Object.values(shown)) expect(value).not.toMatch(/[가-힣]/);
  });

  it.each(LANGS)("PK-2 %s: 첫 줄은 deny(점검하고), 둘째는 once(점검 없이) — 어떤 scopes 에서도", (lang) => {
    const text = cliText(lang).confirm;
    const expected = {
      register: [
        { label: text.skipDryRunDeny, answer: "deny" },
        { label: text.skipDryRunOnce, answer: "once" },
      ],
      update: [
        { label: text.skipDryRunUpdateDeny, answer: "deny" },
        { label: text.skipDryRunUpdateOnce, answer: "once" },
      ],
    };
    for (const name of ["register", "update"] as const) {
      for (const scopes of [undefined, ["once"], WIDE]) {
        const challenge = parsePermissionChallengeParams({ ...PICKERS[name], scopes });
        expect(buildConfirmOptions(challenge, text), `${name} ${String(scopes)}`).toEqual(expected[name]);
      }
    }
  });

  it.each(LANGS)("PK-3 %s: 번호 붙은 두 줄을 그리고 커서는 첫 줄, 안내는 이 창의 것 한 번", (lang) => {
    const text = cliText(lang).confirm;
    const windows = {
      register: [text.skipDryRunTitle("p"), text.skipDryRunDeny, text.skipDryRunOnce],
      update: [text.skipDryRunUpdateTitle("p"), text.skipDryRunUpdateDeny, text.skipDryRunUpdateOnce],
    } as const;
    for (const name of ["register", "update"] as const) {
      const [title, deny, once] = windows[name];
      const out = draw(parsePermissionChallengeParams(PICKERS[name]), text);
      expect(out, name).toContain(title);
      expect(out, name).toContain(`▶ 1. ${deny}`);
      expect(out, name).toContain(`  2. ${once}`);
      expect(occurrences(out, "▶"), name).toBe(1);
      expect(out.indexOf(`1. ${deny}`), name).toBeLessThan(out.indexOf(`2. ${once}`));
      expect(occurrences(out, text.skipDryRunKeys), name).toBe(1);
      expect(out, name).not.toContain(text.keys);
    }
  });

  /** Keys pressed after the guard and the one answer they give. A move is waited for on screen before the next key. */
  const SEQUENCES: ReadonlyArray<{ name: string; keys: readonly string[]; answer: "once" | "deny" }> = [
    { name: "Enter", keys: [ENTER], answer: "deny" },
    { name: "1", keys: ["1"], answer: "deny" },
    { name: "2", keys: ["2"], answer: "once" },
    { name: "↓ Enter", keys: [DOWN, ENTER], answer: "once" },
    { name: "j Enter", keys: ["j", ENTER], answer: "once" },
    { name: "↓ 1", keys: [DOWN, "1"], answer: "deny" },
    { name: "↓ ↑ Enter", keys: [DOWN, UP, ENTER], answer: "deny" },
    { name: "j k Enter", keys: ["j", "k", ENTER], answer: "deny" },
  ];

  it.each(Object.entries(PICKERS))("PK-4 %s 창: 키와 답 — 숫자키는 Enter 없이 바로 답한다", async (_name, raw) => {
    await Promise.all(
      SEQUENCES.map(({ name, keys, answer }) =>
        withPicker(raw, async ({ press, frame, onSelect, first, second }) => {
          await pastGuard();
          for (const key of keys) {
            press(key);
            if (key === DOWN || key === "j") await vi.waitFor(() => expect(frame()).toContain(`▶ ${second}`));
            if (key === UP || key === "k") await vi.waitFor(() => expect(frame()).toContain(`▶ ${first}`));
          }
          await vi.waitFor(() => expect(onSelect, name).toHaveBeenCalledExactlyOnceWith(answer));
        }),
      ),
    );
  });

  it.each(Object.entries(PICKERS))("PK-5 %s 창: Esc 는 열자마자도 나중에도 답을 보내지 않는다", async (_name, raw) => {
    await withPicker(raw, async ({ press, frame, onSelect, first }) => {
      press(ESC);
      await sleep(QUIET_MS);
      expect(onSelect).not.toHaveBeenCalled();
      await pastGuard();
      press(ESC);
      await sleep(QUIET_MS);
      expect(onSelect).not.toHaveBeenCalled();
      expect(frame()).toContain(`▶ ${first}`);
      press(ENTER);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("deny"));
    });
  });

  it.each(Object.entries(PICKERS))("PK-6 %s 창: 둘째 줄에서 Esc 를 눌러도 커서가 그대로다", async (_name, raw) => {
    await withPicker(raw, async ({ press, frame, onSelect, second }) => {
      await pastGuard();
      press(DOWN);
      await vi.waitFor(() => expect(frame()).toContain(`▶ ${second}`));
      press(ESC);
      await sleep(QUIET_MS);
      expect(onSelect).not.toHaveBeenCalled();
      expect(frame()).toContain(`▶ ${second}`);
      press(ENTER);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("once"));
    });
  });

  it.each(Object.entries(PICKERS))("PK-7 %s 창: 보호 시간 안의 숫자키는 버린다(미루지 않는다)", async (_name, raw) => {
    await withPicker(raw, async ({ press, frame, onSelect, first }) => {
      press("1");
      await sleep(50);
      press("2");
      await pastGuard();
      expect(onSelect).not.toHaveBeenCalled();
      expect(frame()).toContain(`▶ ${first}`);
      press("2");
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("once"));
    });
  });

  it.each(Object.entries(PICKERS))("PK-8 %s 창: 보호 시간 안에도 ↓ 는 커서를 옮기고 Enter 는 버린다", async (_name, raw) => {
    await withPicker(raw, async ({ press, frame, onSelect, second }) => {
      press(DOWN);
      await vi.waitFor(() => expect(frame()).toContain(`▶ ${second}`));
      press(ENTER);
      await pastGuard();
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  it.each(Object.entries(PICKERS))("PK-9 %s 창: 범위 밖·묶음 숫자와 Esc 가 붙은 숫자는 고르지 않는다", async (_name, raw) => {
    await withPicker(raw, async ({ press, frame, onSelect, first }) => {
      await pastGuard();
      for (const key of ["0", "3", "9", "12", `${ESC}2`]) {
        press(key);
        await sleep(QUIET_MS);
        expect(onSelect, JSON.stringify(key)).not.toHaveBeenCalled();
        expect(frame(), JSON.stringify(key)).toContain(`▶ ${first}`);
      }
      press("1");
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("deny"));
    });
  });

  const QUESTION = { title: "q", lines: [], yes: "y-row", no: "n-row" };
  /** A number in front of a row, behind either marker. */
  const NUMBERED = /[▶ ] [12]\. /;

  it.each(Object.entries(OTHERS))("PK-12 %s 창: 숫자키에 반응하지 않는다", async (name, raw) => {
    const onSelect = vi.fn();
    const challenge = parsePermissionChallengeParams(raw);
    const options = buildConfirmOptions(challenge, ko);
    const window = live(React.createElement(ConfirmDialog, { challenge, onSelect, text: ko }));
    try {
      await vi.waitFor(() => expect(window.frame()).toContain(`▶ ${options[0]?.label}`));
      await pastGuard();
      for (const key of ["1", "2"]) {
        window.press(key);
        await sleep(QUIET_MS);
        expect(onSelect, name).not.toHaveBeenCalled();
      }
      expect(window.frame()).toContain(`▶ ${options[0]?.label}`);
      window.press(ENTER);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith(options[0]?.answer));
    } finally {
      window.app.unmount();
    }
  });

  it("PK-12 예/아니오 질문 창: 숫자키에 반응하지 않는다", async () => {
    const onAnswer = vi.fn();
    const window = live(React.createElement(ConfirmDialog, { question: QUESTION, onAnswer, text: ko }));
    try {
      await vi.waitFor(() => expect(window.frame()).toContain(`▶ ${QUESTION.yes}`));
      await pastGuard();
      for (const key of ["1", "2"]) {
        window.press(key);
        await sleep(QUIET_MS);
        expect(onAnswer).not.toHaveBeenCalled();
      }
      window.press(ENTER);
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(true));
    } finally {
      window.app.unmount();
    }
  });

  it.each(Object.entries(OTHERS))("PK-13 %s 창: Esc 는 그대로 거절이고 번호가 붙지 않는다", async (name, raw) => {
    const onSelect = vi.fn();
    const challenge = parsePermissionChallengeParams(raw);
    expect(draw(challenge, ko), name).not.toMatch(NUMBERED);
    const window = live(React.createElement(ConfirmDialog, { challenge, onSelect, text: ko }));
    try {
      await vi.waitFor(() => expect(window.frame()).toContain(ko.keys));
      window.press(ESC);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledExactlyOnceWith("deny"));
    } finally {
      window.app.unmount();
    }
  });

  it("PK-13 예/아니오 질문 창: Esc 는 그대로 아니오이고 번호가 붙지 않는다", async () => {
    const onAnswer = vi.fn();
    const element = React.createElement(ConfirmDialog, { question: QUESTION, onAnswer, text: ko });
    expect(renderToString(element, { columns: 200 })).not.toMatch(NUMBERED);
    const window = live(element);
    try {
      await vi.waitFor(() => expect(window.frame()).toContain(ko.keys));
      window.press(ESC);
      await vi.waitFor(() => expect(onAnswer).toHaveBeenCalledExactlyOnceWith(false));
    } finally {
      window.app.unmount();
    }
  });

  it("PK-14 목적 없는 cron 요청은 일반 창 그대로다", () => {
    const challenge = parsePermissionChallengeParams(OTHERS["cronWithoutPurpose"]!);
    expect(buildConfirmOptions(challenge, ko)).toEqual([
      { label: ko.scope.once, answer: "once" },
      { label: ko.deny, answer: "deny" },
    ]);
    const out = draw(challenge, ko);
    expect(out).toContain(`▶ ${ko.scope.once}`);
    expect(out).toContain(ko.keys);
    expect(out).not.toContain(ko.skipDryRunKeys);
  });

  it.each(LANGS)("KH-4 %s: 다른 승인 창과 질문 창은 공용 안내 그대로다", (lang) => {
    const text = cliText(lang).confirm;
    for (const [name, raw] of Object.entries(OTHERS)) {
      const out = draw(parsePermissionChallengeParams(raw), text);
      expect(out, name).toContain(text.keys);
      expect(out, name).not.toContain(text.skipDryRunKeys);
    }
    const question = renderToString(
      React.createElement(ConfirmDialog, { question: { title: "q", lines: [], yes: "y", no: "n" }, onAnswer: vi.fn(), text }),
      { columns: 200 },
    );
    expect(question).toContain(text.keys);
    expect(question).not.toContain(text.skipDryRunKeys);
  });

  const WIDTHS = [30, 40, 60, 120] as const;
  const LONG = Array.from({ length: 40 }, (_, i) => `step ${i}`).join("\n");
  const PROMPTS = {
    short: "hi",
    wrapping: "word ".repeat(40).trim(),
    multiline: LONG,
    korean: "한글로만 된 아주 긴 지시입니다 ".repeat(20).trim(),
    tabbed: Array.from({ length: 12 }, (_, i) => `\tcol ${i}\t\tvalue ${i}`).join("\n"),
    blank: Array.from({ length: 12 }, (_, i) => `part ${i}\n`).join("\n"),
  };
  const picker = (prompt: string, action?: "update") => parsePermissionChallengeParams(cron({ prompt, ...(action ? { action } : {}) }));
  const rows = (out: string): number => out.split("\n").length;
  // A label may wrap, so compare without frame cells and whitespace.
  const flat = (text: string): string => text.replace(/[│\s]/g, "");

  // A row counted too few only shows at some heights, so every height from the smallest window to the uncut one is
  // drawn.
  it.each(LANGS)("KH-5·PK-10 %s: 최소 높이부터 전체 높이까지 어느 maxRows 에서도 넘지 않고 번호 붙은 두 선택지가 남는다", (lang) => {
    const text = cliText(lang).confirm;
    for (const action of [undefined, "update"] as const) {
      const labels = buildConfirmOptions(picker("hi", action), text).map((o, i) => `${i + 1}. ${o.label}`);
      for (const [name, prompt] of Object.entries(PROMPTS)) {
        for (const columns of WIDTHS) {
          const full = rows(draw(picker(prompt, action), text, { columns }));
          const floor = rows(draw(picker(prompt, action), text, { maxRows: 1, columns }));
          for (let maxRows = floor; maxRows <= full + 1; maxRows += 1) {
            const out = draw(picker(prompt, action), text, { maxRows, columns });
            const where = `${action ?? "register"} ${name} columns ${columns} maxRows ${maxRows}`;
            expect(rows(out), where).toBeLessThanOrEqual(maxRows);
            for (const label of labels) expect(flat(out), where).toContain(flat(label));
          }
        }
      }
    }
  }, 60_000);

  // A window has a smallest height per width: its fixed lines are never cut. These are the heights with this hint.
  const FLOORS = { ko: [11, 10, 9, 9], en: [14, 12, 9, 9] } as const;

  it.each(LANGS)("KH-6 %s: 폭마다의 최소 높이는 이 값이고, 넓으면 안내가 한 줄이다", (lang) => {
    const text = cliText(lang).confirm;
    const floors = WIDTHS.map((columns) => rows(draw(picker(LONG), text, { maxRows: 1, columns })));
    expect(floors).toEqual(FLOORS[lang]);
    expect(draw(picker(LONG), text, { maxRows: 20, columns: 120 })).toContain(text.skipDryRunKeys);
  });

  const STEPS = Array.from({ length: 40 }, (_, i) => `step-${String(i).padStart(2, "0")}`);
  const noteHead = (text: ReturnType<typeof cliText>["confirm"]) => text.skipDryRunNote.slice(0, 12);
  /** The "N more lines" notice without its number. */
  const noticeTail = (text: ReturnType<typeof cliText>["confirm"]) => text.moreLines(7).split("7")[1] ?? "";

  it.each(LANGS)("F-D1 %s: 안 들어가는 여러 줄 지시는 앞 줄부터 보이고 남은 화면 줄 수를 알린다", (lang) => {
    const text = cliText(lang).confirm;
    const challenge = picker(STEPS.join("\n"));
    const shownSteps = (maxRows: number): number => {
      const out = draw(challenge, text, { maxRows, columns: 400 });
      const k = STEPS.filter((step) => out.includes(step)).length;
      expect(k).toBeGreaterThanOrEqual(1);
      for (const step of STEPS.slice(0, k)) expect(out).toContain(step);
      expect(out).not.toContain(STEPS[k]);
      expect(out).toContain(text.moreLines(STEPS.length - k + 1));
      expect(out).not.toContain(noteHead(text));
      for (const [i, option] of buildConfirmOptions(challenge, text).entries()) expect(out).toContain(`${i + 1}. ${option.label}`);
      expect(rows(out)).toBeLessThanOrEqual(maxRows);
      return k;
    };
    expect(shownSteps(21)).toBe(shownSteps(20) + 1);
  });

  it.each(LANGS)("F-D2 %s: 줄바꿈 없는 긴 지시도 앞부분이 보인다", (lang) => {
    const text = cliText(lang).confirm;
    const out = draw(picker("word ".repeat(200).trim()), text, { maxRows: 20, columns: 40 });
    expect(out).toContain("word word");
    const more = Array.from({ length: 100 }, (_, i) => text.moreLines(i + 1));
    expect(more.some((notice) => out.includes(notice))).toBe(true);
    expect(rows(out)).toBeLessThanOrEqual(20);
  });

  const BODIES = { multiline: STEPS, long: ["word ".repeat(200).trim()] };
  const WINDOWS = {
    rollback: (lines: readonly string[]) => ({
      ...OTHERS["rollback"],
      rollback: { project: "p", file: "AGENTS.md", sources: ["web_fetch"], lines, changedSince: false },
    }),
    profile: (lines: readonly string[]) => ({ ...OTHERS["profile"], change: { add: lines.join("\n") } }),
  };

  it.each(Object.entries(WINDOWS))("F-D3 %s 창: 어느 높이에서도 넘지 않고 선택지와 고정 줄이 남는다", (_name, build) => {
    for (const [body, lines] of Object.entries(BODIES)) {
      const challenge = parsePermissionChallengeParams(build(lines));
      const labels = buildConfirmOptions(challenge, ko).map((o) => o.label);
      for (const columns of WIDTHS) {
        const full = rows(draw(challenge, ko, { columns }));
        const smallest = draw(challenge, ko, { maxRows: 1, columns });
        // Every row of the smallest window except its "N more lines" notice is a fixed one.
        const fixed = smallest.split("\n").filter((row) => !row.includes(noticeTail(ko)));
        for (let maxRows = rows(smallest); maxRows <= full + 1; maxRows += 1) {
          const out = draw(challenge, ko, { maxRows, columns });
          const where = `${body} columns ${columns} maxRows ${maxRows}`;
          expect(rows(out), where).toBeLessThanOrEqual(maxRows);
          for (const label of labels) expect(flat(out), where).toContain(flat(label));
          for (const row of fixed) expect(out, where).toContain(row);
        }
      }
    }
  }, 60_000);

  it.each(LANGS)("F-D4 %s: 빈 줄과 같은 줄이 반복돼도 원문 순서 그대로이고 key 경고가 없다", (lang) => {
    const text = cliText(lang).confirm;
    const lines = ["first", "", "same", "same", "", ...Array.from({ length: 10 }, () => ["same", ""]).flat(), "last"];
    const challenge = picker(lines.join("\n"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const maxRows of [18, 60]) {
        const inner = draw(challenge, text, { maxRows, columns: 400 })
          .split("\n")
          .map((row) => row.replace(/^│ | *│$/g, ""));
        const start = inner.findIndex((row) => row.endsWith("first"));
        expect(start).toBeGreaterThanOrEqual(0);
        const notice = inner.findIndex((row) => row.includes(noticeTail(text)));
        const end = notice >= 0 ? notice : start + lines.length;
        expect(end - start).toBeGreaterThan(4);
        expect(inner.slice(start + 1, end)).toEqual(lines.slice(1, end - start));
      }
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});
