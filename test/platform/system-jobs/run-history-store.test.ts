import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSystemJobRunLine, type SystemJobRunLine } from "../../../src/contracts/system-jobs/job.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { jsonLineFormat } from "../../../src/platform/fs/json-lines.js";
import { RUN_LINES, SystemJobRunHistoryStore } from "../../../src/platform/system-jobs/run-history-store.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

function line(startedAt: string, extra: Partial<SystemJobRunLine> = {}): SystemJobRunLine {
  return {
    job: "distill",
    projectId: "p",
    trigger: "scheduled",
    startedAt,
    endedAt: startedAt,
    outcome: "done",
    llmCalls: 1,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    model: "m",
    summary: "s",
    ...extra,
  };
}

describe("시스템 작업 실행 이력 저장소", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = makeTempDir("sj-hist-");
  });
  afterEach(() => cleanupDir(dataDir));

  it("R4 파일이 없으면 빈 목록", () => {
    expect(new SystemJobRunHistoryStore({ dataDir }).read("p")).toEqual([]);
  });

  it("R5 append 는 줄을 더하기만 한다 — 두 번이면 두 줄, 첫 줄은 그대로", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    const a = line("2026-10-25T01:00:00.000Z");
    const b = line("2026-10-25T02:00:00.000Z", { outcome: "failed", reason: "x" });
    store.append("p", a);
    const file = dataLayout(dataDir).projectState("p").systemJobRunsFile;
    const firstText = fs.readFileSync(file, "utf-8");
    store.append("p", b);
    const text = fs.readFileSync(file, "utf-8");
    expect(text.startsWith(firstText)).toBe(true);
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(store.read("p")).toEqual([a, b]);
  });

  it("R4 전역 기록은 프로젝트 기록과 다른 파일", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    store.append(undefined, line("2026-10-25T01:00:00.000Z", { projectId: undefined }));
    expect(store.read(undefined)).toHaveLength(1);
    expect(store.read("p")).toEqual([]);
    expect(fs.existsSync(dataLayout(dataDir).systemJobRunsFile)).toBe(true);
  });

  it("R4 sinceMs 경계 — 시작 시각이 sinceMs 와 같은 줄은 포함(inclusive), 1ms 이르면 제외", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    const at = "2026-10-25T01:00:00.000Z";
    const ms = Date.parse(at);
    store.append("p", line(new Date(ms - 1).toISOString()));
    store.append("p", line(at));
    store.append("p", line(new Date(ms + 1).toISOString()));
    const got = store.read("p", { sinceMs: ms });
    expect(got.map((l) => l.startedAt)).toEqual([at, new Date(ms + 1).toISOString()]);
  });

  it("R5 깨진 줄은 건너뛰고 나머지를 읽으며 경고는 한 번", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobRunHistoryStore({ dataDir, logger });
    const a = line("2026-10-25T01:00:00.000Z");
    const b = line("2026-10-25T02:00:00.000Z");
    store.append("p", a);
    const file = dataLayout(dataDir).projectState("p").systemJobRunsFile;
    fs.appendFileSync(file, '{"job":"distill","startedAt":\n', "utf-8");
    fs.appendFileSync(file, `${JSON.stringify({ ...b, outcome: "weird" })}\n`, "utf-8");
    store.append("p", b);

    expect(store.read("p")).toEqual([a, b]);
    const warns = logger.snapshot().filter((e) => e.event === "system_jobs.history.bad_lines");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.["skipped"]).toBe(2);
  });
});

describe("실행 이력 읽기 — sinceMs 와 깨진 줄 셈 (T-1546)", () => {
  it("sinceMs 로 빠진 정상 줄은 skipped 에 섞이지 않는다", () => {
    const dataDir = makeTempDir("sj-since-");
    try {
      const logger = new InMemoryStructuredLogger();
      const store = new SystemJobRunHistoryStore({ dataDir, logger });
      const old1 = line("2026-10-01T00:00:00.000Z");
      const old2 = line("2026-10-02T00:00:00.000Z");
      const fresh = line("2026-10-20T00:00:00.000Z");
      store.append("p", old1);
      store.append("p", old2);
      fs.appendFileSync(dataLayout(dataDir).projectState("p").systemJobRunsFile, "{torn\n", "utf-8");
      store.append("p", fresh);
      expect(store.read("p", { sinceMs: Date.parse("2026-10-10T00:00:00.000Z") })).toEqual([fresh]);
      const warns = logger.snapshot().filter((e) => e.event === "system_jobs.history.bad_lines");
      expect(warns).toHaveLength(1);
      expect(warns[0]?.["skipped"]).toBe(1);
    } finally {
      cleanupDir(dataDir);
    }
  });
});

describe("실행 이력 줄 정리 (prune) — run 20261025_state-retention §5 H", () => {
  const NOW = Date.parse("2026-10-25T12:00:00.000Z");
  const DAY = 86_400_000;
  const CUTOFF = NOW - 90 * DAY;
  const iso = (ms: number) => new Date(ms).toISOString();
  let dataDir: string;
  let file: string;
  beforeEach(() => {
    dataDir = makeTempDir("sj-prune-");
    file = dataLayout(dataDir).projectState("p").systemJobRunsFile;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDir(dataDir);
  });

  function seed(store: SystemJobRunHistoryStore): void {
    store.append("p", line(iso(NOW - 91 * DAY)));
    store.append("p", line(iso(NOW - 89 * DAY)));
    store.append("p", line(iso(NOW - 92 * DAY)));
    store.append("p", line(iso(NOW - 10 * DAY)));
    store.append("p", line(iso(NOW - DAY)));
  }

  it("H2 오래된 줄만 빠지고 나머지는 바이트·순서 그대로, 뒤이은 덧붙이기도 정상", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    seed(store);
    const keptRaw = fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .filter((raw, i) => raw !== "" && i !== 0 && i !== 2);
    const expected = store.read("p").filter((l) => Date.parse(l.startedAt) >= CUTOFF);
    expect(store.prune("p", CUTOFF)).toBe(2);
    expect(fs.readFileSync(file, "utf-8")).toBe(`${keptRaw.join("\n")}\n`);
    expect(store.read("p")).toEqual(expected);
    const next = line(iso(NOW));
    store.append("p", next);
    expect(store.read("p")).toEqual([...expected, next]);
  });

  it("H3 읽을 수 없는 줄(깨진 JSON·startedAt 없음·날짜 아님)은 남고 세지 않는다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    store.append("p", line(iso(NOW - 100 * DAY)));
    const { startedAt: _drop, ...noStart } = line(iso(NOW - 100 * DAY));
    const junk = ['{"job":"distill","startedAt":', JSON.stringify(noStart), JSON.stringify(line("not-a-date"))];
    fs.appendFileSync(file, `${junk.join("\n")}\n`, "utf-8");
    expect(store.prune("p", CUTOFF)).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(`${junk.join("\n")}\n`);
  });

  it("H9 prune 은 동기 — 반환값이 Promise 가 아니다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    seed(store);
    const result: unknown = store.prune("p", CUTOFF);
    expect(typeof result).toBe("number");
    expect(result instanceof Promise).toBe(false);
  });

  it("H4 파일이 없으면 0 이고 새로 만들지 않는다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    expect(store.prune("p", CUTOFF)).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("H5 지울 줄이 없으면 다시 쓰지 않는다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    store.append("p", line(iso(NOW - DAY)));
    const old = new Date(NOW - 5 * DAY);
    fs.utimesSync(file, old, old);
    const before = fs.readFileSync(file);
    const mtime = fs.statSync(file).mtimeMs;
    expect(store.prune("p", CUTOFF)).toBe(0);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  it("H6 전역·프로젝트 범위는 자기 파일만 바뀐다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    store.append(undefined, line(iso(NOW - 100 * DAY), { projectId: undefined }));
    store.append("p", line(iso(NOW - 100 * DAY)));
    expect(store.prune(undefined, CUTOFF)).toBe(1);
    expect(store.read(undefined)).toEqual([]);
    expect(store.read("p")).toHaveLength(1);
  });

  it("H7 읽은 뒤 다른 쪽이 덧붙이면 이번 회차는 건너뛴다 — 덧붙인 줄이 남는다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobRunHistoryStore({ dataDir, logger });
    store.append("p", line(iso(NOW - 100 * DAY)));
    const late = line(iso(NOW));
    const realRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementationOnce(((...args: Parameters<typeof fs.readFileSync>) => {
      const text = realRead(...args);
      fs.appendFileSync(file, `${JSON.stringify(late)}\n`, "utf-8");
      return text;
    }) as typeof fs.readFileSync);
    expect(store.prune("p", CUTOFF)).toBe(0);
    vi.restoreAllMocks();
    expect(store.read("p").map((l) => l.startedAt)).toEqual([iso(NOW - 100 * DAY), iso(NOW)]);
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.history.prune_skipped")).toHaveLength(1);
  });

  it("H8 원자적 — rename 실패면 원본 그대로, 성공 뒤 임시 파일 없음", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    seed(store);
    const before = fs.readFileSync(file);
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("rename failed");
    });
    expect(store.prune("p", CUTOFF)).toBe(0);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    vi.restoreAllMocks();
    const dir = path.dirname(file);
    for (const name of fs.readdirSync(dir)) if (name.includes(".tmp-")) fs.rmSync(path.join(dir, name));
    expect(store.prune("p", CUTOFF)).toBe(2);
    expect(fs.readdirSync(dir).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });
});

describe("실행 이력 줄 판 (T-1737)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = makeTempDir("sj-version-");
  });
  afterEach(() => cleanupDir(dataDir));
  const newerLine = JSON.stringify({ v: 2, job: "distill", startedAt: "2026-01-01T00:00:00.000Z", shape: "future" });

  it("T-1737 H1 더 새 줄은 조회에서 빠지고 newer_lines 로 따로 알린다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobRunHistoryStore({ dataDir, logger });
    const a = line("2026-10-25T01:00:00.000Z");
    store.append("p", a);
    fs.appendFileSync(dataLayout(dataDir).projectState("p").systemJobRunsFile, `${newerLine}\n`, "utf-8");
    expect(store.read("p")).toEqual([a]);
    const events = logger.snapshot().map((e) => e.event);
    expect(events).not.toContain("system_jobs.history.bad_lines");
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.history.newer_lines")).toEqual([
      expect.objectContaining({ level: "warn", projectId: "p", count: 1 }),
    ]);
  });

  it("T-1737 H2 오래된 줄 지우기는 더 새 줄을 바이트 그대로 남긴다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    const file = dataLayout(dataDir).projectState("p").systemJobRunsFile;
    store.append("p", line("2026-01-02T00:00:00.000Z"));
    fs.appendFileSync(file, `${newerLine}\n`, "utf-8");
    store.append("p", line("2026-10-25T00:00:00.000Z"));
    expect(store.prune("p", Date.parse("2026-06-01T00:00:00.000Z"))).toBe(1);
    expect(fs.readFileSync(file, "utf-8").split("\n")).toContain(newerLine);
  });

  it("T-1737 H3 v:1 이 적힌 줄은 깨진 줄이 아니다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobRunHistoryStore({ dataDir, logger });
    const a = { ...line("2026-10-25T01:00:00.000Z"), v: 1 as const };
    fs.mkdirSync(path.dirname(dataLayout(dataDir).projectState("p").systemJobRunsFile), { recursive: true });
    fs.writeFileSync(dataLayout(dataDir).projectState("p").systemJobRunsFile, `${JSON.stringify(a)}\n`, "utf-8");
    expect(store.read("p")).toEqual([a]);
    expect(logger.snapshot()).toEqual([]);
  });

  it("T-1737 H4 새로 쓰는 줄에는 v 를 쓰지 않는다", () => {
    const store = new SystemJobRunHistoryStore({ dataDir });
    store.append("p", line("2026-10-25T01:00:00.000Z"));
    const written = JSON.parse(fs.readFileSync(dataLayout(dataDir).projectState("p").systemJobRunsFile, "utf-8")) as object;
    expect(written).not.toHaveProperty("v");
  });
});

describe("실행 이력의 낮은 판 줄을 읽을 때 올린다 (T-1755)", () => {
  const CUTOFF = Date.parse("2026-06-01T00:00:00.000Z");
  const OLD = "2026-01-02T00:00:00.000Z";
  const RECENT = "2026-10-25T00:00:00.000Z";
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

  let dataDir: string;
  let file: string;
  let logger: InMemoryStructuredLogger;
  let store: SystemJobRunHistoryStore;

  /** 1판은 시작 시각을 `began` 에, 2판은 `startedAt` 에 둔다. 지금 파서는 1판 모양을 거절한다. `job: "boom"` 이면 단계가 던진다. */
  const lineFormat = jsonLineFormat<SystemJobRunLine>({
    version: 2,
    steps: {
      1: (raw) => {
        if (!isObject(raw)) return raw;
        if (raw.job === "boom") throw new Error("SECRET-LINE");
        const { began, ...rest } = raw;
        return { ...rest, v: 2, startedAt: began };
      },
    },
    parse: (value) => {
      if (!isObject(value)) return parseSystemJobRunLine(value);
      const { v: _v, ...rest } = value;
      return parseSystemJobRunLine(rest);
    },
  });
  const v1 = (startedAt: string, extra: Partial<SystemJobRunLine> = {}) => {
    const { startedAt: began, ...rest } = line(startedAt, extra);
    return { ...rest, began };
  };
  const put = (...lines: string[]) => fs.writeFileSync(file, lines.map((raw) => `${raw}\n`).join(""), "utf-8");

  beforeEach(() => {
    dataDir = makeTempDir("sj-older-");
    file = dataLayout(dataDir).projectState("p").systemJobRunsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    logger = new InMemoryStructuredLogger();
    store = new SystemJobRunHistoryStore({ dataDir, logger, lineFormat });
  });
  afterEach(() => cleanupDir(dataDir));

  function putMixed() {
    put(
      JSON.stringify(v1(OLD)),
      JSON.stringify({ v: 2, ...line(RECENT) }),
      JSON.stringify(v1(RECENT, { job: "boom" })),
    );
  }

  it("T-1755 RH1 올려 읽고 못 올린 줄은 older_lines 로 한 번 알린다", () => {
    putMixed();
    expect(store.read("p")).toEqual([line(OLD), line(RECENT)]);
    expect(logger.snapshot()).toEqual([
      expect.objectContaining({ level: "warn", event: "system_jobs.history.older_lines", projectId: "p", count: 1 }),
    ]);
  });

  it("T-1755 RH2 prune 은 올린 값의 날짜로 오래된 줄을 지운다", () => {
    const recent = JSON.stringify(v1(RECENT));
    put(JSON.stringify(v1(OLD)), recent);
    expect(store.prune("p", CUTOFF)).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(`${recent}\n`);
  });

  it("T-1755 RH3 prune 은 남기는 옛 줄을 원문 그대로 쓴다", () => {
    const { began, ...rest } = v1(RECENT);
    const raw = `  { "began" : "${began}",  ${JSON.stringify(rest).slice(1)} `;
    put(JSON.stringify(v1(OLD)), raw);
    expect(store.prune("p", CUTOFF)).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(`${raw}\n`);
  });

  it("T-1755 RH4 prune 은 올리지 못한 줄을 지우지 않는다", () => {
    const thrown = JSON.stringify(v1(OLD, { job: "boom" }));
    const refused = JSON.stringify(v1(OLD, { llmCalls: -1 }));
    put(JSON.stringify(v1(OLD)), thrown, refused);
    expect(store.prune("p", CUTOFF)).toBe(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(`${thrown}\n${refused}\n`);
  });

  it("T-1755 OL1 단계의 오류 문장은 로그에 없다", () => {
    putMixed();
    store.read("p");
    expect(logger.snapshot().map((e) => e.event)).toEqual(["system_jobs.history.older_lines"]);
    expect(JSON.stringify(logger.snapshot())).not.toContain("SECRET-LINE");
  });

  it("T-1755 BY1 read 는 파일과 폴더를 바꾸지 않는다", () => {
    putMixed();
    const dir = path.dirname(file);
    const snapshot = () => fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf-8")]);
    const before = snapshot();
    expect(store.read("p")).toHaveLength(2);
    expect(snapshot()).toEqual(before);
  });

  it("T-1755 WV2 쓰는 줄의 판은 형식의 판과 같다", () => {
    new SystemJobRunHistoryStore({ dataDir }).append("p", line(RECENT));
    const written: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(isObject(written) ? (written.v ?? 1) : undefined).toBe(RUN_LINES.version);
  });
});
