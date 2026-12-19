import React from "react";
import { render } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import stringWidth from "string-width";
import type { UsageScreenModel } from "../../../../../src/adapters/channels/cli/usage-screen.js";
import {
  colorEnabled,
  OVERLAY_OPEN_DELAY_MS,
  UsageOverlay,
} from "../../../../../src/adapters/channels/cli/components/UsageOverlay.js";

const ENTER_ALT = "\x1B[?1049h";
const LEAVE_ALT = "\x1B[?1049l";

const MODEL: UsageScreenModel = {
  hint: { keys: ["esc", "q"], text: "esc 또는 q 를 누르면 닫습니다" },
  chapters: [{ title: "본문 제목", body: { kind: "notice", lines: ["body"] } }],
};

describe("colorEnabled", () => {
  it("NO_COLOR 가 없거나 비어 있으면 색을 쓰고, 비어 있지 않으면 쓰지 않는다", () => {
    expect(colorEnabled({})).toBe(true);
    expect(colorEnabled({ NO_COLOR: "" })).toBe(true);
    expect(colorEnabled({ NO_COLOR: "1" })).toBe(false);
  });
});

function fakeInkTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.isTTY = true;
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (on: boolean) => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  return { stdout, stdin };
}

describe("UsageOverlay", () => {
  let writes: string[];
  let spy: { mockRestore: () => void };
  const savedNoColor = process.env["NO_COLOR"];

  beforeEach(() => {
    delete process.env["NO_COLOR"];
    writes = [];
    spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as never);
  });
  afterEach(() => {
    spy.mockRestore();
    if (savedNoColor === undefined) delete process.env["NO_COLOR"];
    else process.env["NO_COLOR"] = savedNoColor;
  });

  /** SGR styling only — the alternate-screen switches (`?1049h`) are not counted. */
  // eslint-disable-next-line no-control-regex
  const sgrCount = (text: string): number => (text.match(/\x1B\[[0-9;]*m/g) ?? []).length;

  function mount(onClose: () => void) {
    const term = fakeInkTerminal();
    const app = render(React.createElement(UsageOverlay, { model: MODEL, onClose }), {
      stdout: term.stdout as never,
      stdin: term.stdin as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    return { ...term, app };
  }
  const outText = (): string => writes.join("");

  it("마운트 직후에는 아무것도 쓰지 않고 지연 뒤에 대체 화면과 본문을 쓴다", async () => {
    const t = mount(() => {});
    try {
      expect(outText()).not.toContain(ENTER_ALT);
      await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT), { timeout: OVERLAY_OPEN_DELAY_MS * 5 });
      expect(outText()).toContain("body");
      expect(outText()).toContain("본문 제목");
    } finally {
      t.app.unmount();
    }
  });

  it("renders the model with color when NO_COLOR is unset", async () => {
    const t = mount(() => {});
    try {
      await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT));
      expect(sgrCount(outText())).toBeGreaterThan(0);
    } finally {
      t.app.unmount();
    }
  });

  it("renders without escapes when NO_COLOR is non-empty", async () => {
    process.env["NO_COLOR"] = "1";
    const t = mount(() => {});
    try {
      await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT));
      expect(sgrCount(outText())).toBe(0);
    } finally {
      t.app.unmount();
    }
  });

  it("empty NO_COLOR counts as unset", async () => {
    process.env["NO_COLOR"] = "";
    const t = mount(() => {});
    try {
      await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT));
      expect(sgrCount(outText())).toBeGreaterThan(0);
    } finally {
      t.app.unmount();
    }
  });

  it("esc 와 q 만 닫기를 부르고 다른 키는 무시한다", async () => {
    const onClose = vi.fn();
    const t = mount(onClose);
    try {
      await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT));
      for (const key of ["x", "\r", "\u001B[A", "\u001B[B", " "]) t.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(onClose).not.toHaveBeenCalled();

      t.stdin.write("q");
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      t.stdin.write("\u001B");
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    } finally {
      t.app.unmount();
    }
  });

  it("열린 뒤 언마운트하면 대체 화면을 떠나는 시퀀스를 쓴다", async () => {
    const t = mount(() => {});
    await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT));
    expect(outText()).not.toContain(LEAVE_ALT);
    t.app.unmount();
    expect(outText()).toContain(LEAVE_ALT);
    expect(outText().indexOf(ENTER_ALT)).toBeLessThan(outText().indexOf(LEAVE_ALT));
  });

  it("열리기 전에 언마운트하면 아무것도 쓰지 않는다(떠나는 시퀀스도 없다)", async () => {
    const t = mount(() => {});
    t.app.unmount();
    await new Promise((resolve) => setTimeout(resolve, OVERLAY_OPEN_DELAY_MS * 2));
    expect(outText()).not.toContain(ENTER_ALT);
    expect(outText()).not.toContain(LEAVE_ALT);
  });

  it("resize redraws from the model with the new columns, without switching buffers again", async () => {
    process.env["NO_COLOR"] = "1";
    const t = mount(() => {});
    const columnsBefore = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    try {
      await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT));
      writes.length = 0;
      Object.defineProperty(process.stdout, "columns", { value: 20, configurable: true });
      process.stdout.emit("resize");
      expect(outText()).toContain("body");
      expect(outText()).not.toContain("1049");
      const widest = Math.max(...outText().replace("\x1B[2J\x1B[H", "").split("\r\n").map((l) => stringWidth(l)));
      expect(widest).toBeLessThanOrEqual(20);
    } finally {
      if (columnsBefore) Object.defineProperty(process.stdout, "columns", columnsBefore);
      else delete (process.stdout as { columns?: number }).columns;
      t.app.unmount();
    }
  });
});

describe("UsageOverlay scrolling", () => {
  const UP = "\u001B[A";
  const DOWN = "\u001B[B";
  const PAGE_UP = "\u001B[5~";
  const PAGE_DOWN = "\u001B[6~";
  const CLEAR = "\x1B[2J\x1B[H";

  /** Content = margin + title + separator + body lines + margin. */
  const tallModel = (bodyLines: number): UsageScreenModel => ({
    hint: { keys: ["esc", "q"], text: "esc 또는 q 를 누르면 닫습니다" },
    scrollHint: { keys: ["↑↓", "esc", "q"], text: (position, total) => `↑↓ 스크롤 · esc 또는 q 를 누르면 닫습니다 (${position}/${total})` },
    chapters: [{ title: "제목", body: { kind: "notice", lines: Array.from({ length: bodyLines }, (_, i) => `line-${i + 1}`) } }],
  });
  const TALL = tallModel(40); // 44 content lines

  let writes: string[];
  let spy: { mockRestore: () => void };
  const savedNoColor = process.env["NO_COLOR"];
  const rowsBefore = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  const columnsBefore = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  const setRows = (rows: number) => Object.defineProperty(process.stdout, "rows", { value: rows, configurable: true });

  beforeEach(() => {
    process.env["NO_COLOR"] = "1";
    setRows(12);
    Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
    writes = [];
    spy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as never);
  });
  afterEach(() => {
    spy.mockRestore();
    if (savedNoColor === undefined) delete process.env["NO_COLOR"];
    else process.env["NO_COLOR"] = savedNoColor;
    if (rowsBefore) Object.defineProperty(process.stdout, "rows", rowsBefore);
    else delete (process.stdout as { rows?: number }).rows;
    if (columnsBefore) Object.defineProperty(process.stdout, "columns", columnsBefore);
    else delete (process.stdout as { columns?: number }).columns;
  });

  const outText = (): string => writes.join("");
  /** The lines of the last screen written (after the last clear). */
  const lastScreen = (): string[] => {
    const text = outText();
    return text.slice(text.lastIndexOf(CLEAR) + CLEAR.length).split("\r\n");
  };
  const lastHint = (): string => lastScreen().at(-1) ?? "";

  function mount(model: UsageScreenModel, onClose: () => void = () => {}) {
    const term = fakeInkTerminal();
    const element = (m: UsageScreenModel) => React.createElement(UsageOverlay, { model: m, onClose });
    const app = render(element(model), {
      stdout: term.stdout as never,
      stdin: term.stdin as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    return { ...term, app, rerender: (m: UsageScreenModel) => app.rerender(element(m)) };
  }
  async function opened(t: ReturnType<typeof mount>) {
    await vi.waitFor(() => expect(outText()).toContain(ENTER_ALT), { timeout: OVERLAY_OPEN_DELAY_MS * 5 });
    return t;
  }
  async function press(t: ReturnType<typeof mount>, key: string, expectedHint?: string) {
    t.stdin.write(key);
    if (expectedHint !== undefined) await vi.waitFor(() => expect(lastHint()).toContain(expectedHint));
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }

  it("opens at the top with the position, and ↓ redraws one line further without switching buffers", async () => {
    const t = await opened(mount(TALL));
    try {
      expect(lastHint()).toContain("(11/44)");
      writes.length = 0;
      await press(t, DOWN, "(12/44)");
      expect(outText()).not.toContain("1049");
      expect(lastScreen()[0]).toContain("제목");
      expect(lastScreen()).toHaveLength(12);
    } finally {
      t.app.unmount();
    }
  });

  it("arrows, PgUp/PgDn and space move as computed and never close", async () => {
    const onClose = vi.fn();
    const t = await opened(mount(TALL, onClose));
    try {
      await press(t, DOWN, "(12/44)");
      await press(t, DOWN, "(13/44)");
      await press(t, DOWN, "(14/44)");
      await press(t, UP, "(13/44)");
      await press(t, PAGE_DOWN, "(24/44)");
      await press(t, PAGE_UP, "(13/44)");
      await press(t, " ", "(24/44)");
      await press(t, "\r");
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      t.app.unmount();
    }
  });

  it("a resize keeps the position, and clamps it when the range shrinks", async () => {
    const t = await opened(mount(TALL));
    try {
      for (const hint of ["(12/44)", "(13/44)", "(14/44)"]) await press(t, DOWN, hint);
      setRows(20);
      process.stdout.emit("resize");
      expect(lastHint()).toContain("(22/44)");
      expect(lastScreen()).toHaveLength(20);

      setRows(12);
      process.stdout.emit("resize");
      for (let i = 0; i < 4; i += 1) await press(t, PAGE_DOWN);
      expect(lastHint()).toContain("(44/44)");
      setRows(20);
      process.stdout.emit("resize");
      expect(lastHint()).toContain("(44/44)");
      expect(lastScreen()).toHaveLength(20);
      expect(lastScreen().at(-2)).toBe("");
      expect(lastScreen().at(-3)).toContain("line-40");
    } finally {
      t.app.unmount();
    }
  });

  it("a new model is drawn at once, keeping the position or clamping it; a model that fits shows the close hint", async () => {
    const t = await opened(mount(TALL));
    try {
      for (const hint of ["(12/44)", "(13/44)", "(14/44)"]) await press(t, DOWN, hint);
      writes.length = 0;
      t.rerender(tallModel(60));
      await vi.waitFor(() => expect(lastHint()).toContain("(14/64)"));
      expect(outText()).not.toContain("1049");
      t.rerender(tallModel(3));
      await vi.waitFor(() => expect(lastScreen().join("\n")).toContain("line-3"));
      expect(lastHint()).toContain("esc 또는 q 를 누르면 닫습니다");
      expect(lastHint()).not.toMatch(/\(\d+\/\d+\)/);
    } finally {
      t.app.unmount();
    }
  });

  it("q and esc still close after scrolling, once each", async () => {
    const onQ = vi.fn();
    const first = await opened(mount(TALL, onQ));
    try {
      await press(first, DOWN, "(12/44)");
      first.stdin.write("q");
      await vi.waitFor(() => expect(onQ).toHaveBeenCalledTimes(1));
    } finally {
      first.app.unmount();
    }
    writes.length = 0;
    const onEsc = vi.fn();
    const second = await opened(mount(TALL, onEsc));
    try {
      await press(second, PAGE_DOWN, "(22/44)");
      second.stdin.write("\u001B");
      await vi.waitFor(() => expect(onEsc).toHaveBeenCalledTimes(1));
    } finally {
      second.app.unmount();
    }
  });

  it("keys before the screen opens write nothing, and it opens at the top", async () => {
    const t = mount(TALL);
    try {
      t.stdin.write(DOWN);
      t.stdin.write(PAGE_DOWN);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(outText()).toBe("");
      await opened(t);
      expect(lastHint()).toContain("(11/44)");
    } finally {
      t.app.unmount();
    }
  });

  it("keys after closing write nothing", async () => {
    const t = await opened(mount(TALL));
    t.app.unmount();
    expect(outText()).toContain(LEAVE_ALT);
    const after = outText().length;
    t.stdin.write(DOWN);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(outText().length).toBe(after);
  });

  it("scroll keys do nothing when the content fits", async () => {
    setRows(24);
    const t = await opened(mount(tallModel(3)));
    try {
      const after = outText().length;
      await press(t, DOWN);
      await press(t, PAGE_DOWN);
      expect(outText().length).toBe(after);
      expect(lastHint()).toContain("esc 또는 q 를 누르면 닫습니다");
    } finally {
      t.app.unmount();
    }
  });
});
