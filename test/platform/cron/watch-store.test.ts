import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FileCronWatchStore } from "../../../src/platform/cron/watch-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const C = 1_800_000_000_000; // cursor
const OLD = C - 10_000;
const NEW = C + 10_000;
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

let dataDir: string;
let shared: string;
let logger: InMemoryStructuredLogger;
let store: FileCronWatchStore;

function put(rel: string, mtimeMs: number, base = shared): string {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x");
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}
const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
const cursorFile = (projectId: string) => dataLayout(dataDir).projectState(projectId).cronWatchFile;

beforeEach(() => {
  dataDir = makeTempDir("sponge-cron-watch-");
  shared = dataLayout(dataDir).sharedDir;
  logger = new InMemoryStructuredLogger();
  store = new FileCronWatchStore({ dataDir, logger });
});
afterEach(() => {
  cleanupDir(dataDir);
});

describe("FileCronWatchStore.scan", () => {
  it("W1 커서가 없으면 오래된 파일도 새것이다", () => {
    put("daily/out/a.md", OLD);
    expect(store.scan("daily/out", undefined)).toBe("changed");
  });

  it("W2 하위 폴더까지 모든 mtime 이 커서 이하면 그대로다", () => {
    put("daily/out/a.md", OLD);
    put("daily/out/sub/deep/b.md", C);
    expect(store.scan("daily/out", C)).toBe("unchanged");
  });

  it("W3 깊이 2 의 새 파일을 찾는다", () => {
    put("daily/out/a.md", OLD);
    put("daily/out/x/y/new.md", NEW);
    expect(store.scan("daily/out", C)).toBe("changed");
  });

  it("W9 같은 이름으로 덮어써 mtime 이 새로워지면 바뀐 것이다", () => {
    const file = put("daily/out/a.md", OLD);
    expect(store.scan("daily/out", C)).toBe("unchanged");
    fs.utimesSync(file, NEW / 1000, NEW / 1000);
    expect(store.scan("daily/out", C)).toBe("changed");
  });

  it("W10 빈 디렉토리는 그대로(커서 없어도), 사라진 디렉토리는 missing", () => {
    fs.mkdirSync(path.join(shared, "daily/out"), { recursive: true });
    expect(store.scan("daily/out", undefined)).toBe("unchanged");
    fs.rmSync(path.join(shared, "daily"), { recursive: true });
    expect(store.scan("daily/out", C)).toBe("missing");
  });

  it("감시 경로가 파일 하나여도 판정한다", () => {
    put("daily/report.md", NEW);
    expect(store.scan("daily/report.md", C)).toBe("changed");
  });

  it("PM-10 X4 심볼릭 링크를 따라가지 않는다 — 링크 자체의 mtime 만 본다", () => {
    const otherHome = path.join(dataDir, "projects", "other");
    put("secret/new.md", NEW, otherHome);
    fs.mkdirSync(path.join(shared, "x"), { recursive: true });
    const link = path.join(shared, "x", "link");
    fs.symlinkSync(otherHome, link);
    fs.lutimesSync(link, OLD / 1000, OLD / 1000);
    expect(store.scan("x", C)).toBe("unchanged");
    fs.lutimesSync(link, NEW / 1000, NEW / 1000);
    expect(store.scan("x", C)).toBe("changed");
  });

  it("PM-10 X4 감시 루트 자체가 링크여도 따라가지 않는다", () => {
    const otherHome = path.join(dataDir, "projects", "other");
    put("new.md", NEW, otherHome);
    const link = path.join(shared, "rootlink");
    fs.mkdirSync(shared, { recursive: true });
    fs.symlinkSync(otherHome, link);
    fs.lutimesSync(link, OLD / 1000, OLD / 1000);
    expect(store.scan("rootlink", C)).toBe("unchanged");
  });

  it("X11 저장값이 공용 구역 밖이면 보지 않고 missing 이다", () => {
    put("x/new.md", NEW, dataDir);
    expect(store.scan("../x", C)).toBe("missing");
  });

  it("X5 상한을 넘도록 새 파일을 못 찾으면 truncated, 상한 안이면 정상 판정", () => {
    const small = new FileCronWatchStore({ dataDir, logger, scanLimit: 100 });
    for (let i = 0; i < 101; i += 1) put(`big/f${i}.md`, OLD);
    for (let i = 0; i < 50; i += 1) put(`small/f${i}.md`, OLD);
    expect(small.scan("big", C)).toBe("truncated");
    expect(small.scan("small", C)).toBe("unchanged");
  });

  it("X5 기본 상한은 10,000 항목이다 — 10,001 개면 truncated", () => {
    for (let i = 0; i < 10_001; i += 1) put(`big/f${i}.md`, OLD);
    expect(store.scan("big", C)).toBe("truncated");
  });

  it.skipIf(isRoot)("X6 읽을 수 없는 하위 폴더는 건너뛰고 나머지로 판정한다", () => {
    put("daily/out/a.md", OLD);
    const locked = path.join(shared, "daily/out/locked");
    put("daily/out/locked/new.md", NEW);
    fs.chmodSync(locked, 0o000);
    try {
      expect(store.scan("daily/out", C)).toBe("unchanged");
      // Skipping is not silent: the default log level sees it (warn, not debug).
      const skipped = events("cron.watch.dir_unreadable");
      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.level).toBe("warn");
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it("X12 없는 감시 폴더(ENOENT)는 읽기 실패 경고를 남기지 않는다", () => {
    store.scan("daily/missing", C);
    expect(events("cron.watch.dir_unreadable")).toHaveLength(0);
    expect(events("cron.watch.entry_unreadable")).toHaveLength(0);
  });
});

describe("FileCronWatchStore 커서", () => {
  it("W8 커서는 프로젝트 상태 폴더의 cron-watch.json 에 잡별로 남는다", () => {
    store.writeCursor("news", "cron:a", C);
    expect(store.readCursor("news", "cron:a")).toBe(C);
    expect(JSON.parse(fs.readFileSync(cursorFile("news"), "utf-8"))).toEqual({ version: 1, cursors: { "cron:a": C } });
  });

  it("W1 파일이 없으면 커서 없음이고 로그를 남기지 않는다", () => {
    expect(store.readCursor("news", "cron:a")).toBeUndefined();
    expect(events("cron.watch.cursor_unreadable")).toHaveLength(0);
  });

  it.each([
    ["JSON 아님", "{not json"],
    ["스키마 위반", JSON.stringify({ version: 1, cursors: { "cron:a": "x" } })],
  ])("W6 커서 파일이 %s 이면 커서 없음 + cursor_unreadable 1건, 파일은 옮기지 않는다", (_label, text) => {
    fs.mkdirSync(path.dirname(cursorFile("news")), { recursive: true });
    fs.writeFileSync(cursorFile("news"), text);
    expect(store.readCursor("news", "cron:a")).toBeUndefined();
    expect(events("cron.watch.cursor_unreadable")).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(cursorFile("news")))).toEqual(["cron-watch.json"]);
    store.writeCursor("news", "cron:a", C);
    expect(store.readCursor("news", "cron:a")).toBe(C);
  });

  it.skipIf(isRoot)("W6 읽기 권한이 없어도 던지지 않는다", () => {
    store.writeCursor("news", "cron:a", C);
    fs.chmodSync(cursorFile("news"), 0o000);
    try {
      expect(store.readCursor("news", "cron:a")).toBeUndefined();
      expect(events("cron.watch.cursor_unreadable")).toHaveLength(1);
    } finally {
      fs.chmodSync(cursorFile("news"), 0o644);
    }
  });

  it("X7 커서 파일 자리에 폴더가 있으면(읽을 수 없음) 던지지 않고 쓰기를 거부한다 — cursor_write_refused 1건 (T-1229)", () => {
    fs.mkdirSync(cursorFile("news"), { recursive: true });
    expect(() => store.writeCursor("news", "cron:a", C)).not.toThrow();
    expect(events("cron.watch.cursor_write_refused")).toHaveLength(1);
    expect(fs.statSync(cursorFile("news")).isDirectory()).toBe(true);
  });

  it.skipIf(isRoot)("X7b 폴더에 쓸 수 없으면 던지지 않고 cursor_write_failed 1건", () => {
    const dir = path.dirname(cursorFile("news"));
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o555);
    try {
      expect(() => store.writeCursor("news", "cron:a", C)).not.toThrow();
      expect(events("cron.watch.cursor_write_failed")).toHaveLength(1);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  it("SI-1 깨진 커서 파일에 쓰면 원본 바이트 그대로 격리한 뒤 새 커서만 쓰고, 다음 쓰기는 격리본을 더 만들지 않는다", () => {
    const now = 1_700_000_000_000;
    const timed = new FileCronWatchStore({ dataDir, now: () => now });
    fs.mkdirSync(path.dirname(cursorFile("news")), { recursive: true });
    fs.writeFileSync(cursorFile("news"), "{not json");
    timed.writeCursor("news", "cron:a", C);
    expect(fs.readFileSync(`${cursorFile("news")}.corrupt-${now}`, "utf-8")).toBe("{not json");
    expect(timed.readCursor("news", "cron:a")).toBe(C);
    timed.writeCursor("news", "cron:b", C);
    expect(fs.readdirSync(path.dirname(cursorFile("news"))).filter((n) => n.includes(".corrupt-"))).toHaveLength(1);
  });

  it.skipIf(isRoot)("SI-2 읽을 수 없는 커서 파일에는 쓰지 않는다 — 원본 그대로, 격리본 없음", () => {
    store.writeCursor("news", "cron:a", C);
    const before = fs.readFileSync(cursorFile("news"), "utf-8");
    fs.chmodSync(cursorFile("news"), 0o000);
    try {
      store.writeCursor("news", "cron:b", C);
      expect(events("cron.watch.cursor_write_refused")).toHaveLength(1);
    } finally {
      fs.chmodSync(cursorFile("news"), 0o644);
    }
    expect(fs.readFileSync(cursorFile("news"), "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(cursorFile("news"))).filter((n) => n.includes(".corrupt-"))).toEqual([]);
  });

  it("X8 forget 은 그 잡 항목만 지운다", () => {
    store.writeCursor("news", "cron:a", C);
    store.writeCursor("news", "cron:b", C + 1);
    store.forgetCursor("news", "cron:a");
    expect(store.readCursor("news", "cron:a")).toBeUndefined();
    expect(store.readCursor("news", "cron:b")).toBe(C + 1);
  });

  it("커서는 프로젝트마다 다른 파일이다", () => {
    store.writeCursor("news", "cron:a", C);
    expect(store.readCursor("daily", "cron:a")).toBeUndefined();
  });
});
