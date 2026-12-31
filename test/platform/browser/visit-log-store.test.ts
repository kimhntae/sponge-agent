/**
 * 접속 기록 저장소 (T-1501 §5 S-01~S-07).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isVisitLine, type VisitEntry, type VisitLine } from "../../../src/contracts/browser/visit-log.js";
import { jsonLineFormat } from "../../../src/platform/fs/json-lines.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { VISIT_LINES, VisitLogStore } from "../../../src/platform/browser/visit-log-store.js";
import { failFsCalls } from "../../helpers/fs-failure.js";

let root: string;
let logger: InMemoryStructuredLogger;

const ENTRY: VisitEntry = {
  sessionKey: "project:alpha:cli:main",
  window: "anonymous",
  run: "conversation",
  address: "ex.com/p",
  outcome: "opened",
};

function fileOf(projectId: string): string {
  return path.join(root, "state", "projects", projectId, "browser-visits.jsonl");
}

function makeStore(options: { maxBytes?: number; now?: () => Date } = {}) {
  return new VisitLogStore({ visitsFile: fileOf, logger, ...options });
}

function events(name: string) {
  return logger.snapshot().filter((e) => e.event === name);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "visit-log-"));
  fs.mkdirSync(path.dirname(fileOf("alpha")), { recursive: true });
  logger = new InMemoryStructuredLogger();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("VisitLogStore", () => {
  it("S-01 세 번 적으면 세 줄, 각 줄이 계약을 지나고 순서대로", () => {
    const store = makeStore();
    for (const address of ["a.com/1", "a.com/2", "a.com/3"]) store.record("alpha", { ...ENTRY, address });
    const lines = fs.readFileSync(fileOf("alpha"), "utf-8").trim().split("\n");
    const stored = lines.map((raw): unknown => JSON.parse(raw));
    expect(stored.map((line) => (isVisitLine(line) ? line.address : undefined))).toEqual(["a.com/1", "a.com/2", "a.com/3"]);
  });

  it("S-02 상태 폴더가 없으면 아무것도 만들지 않고 throw 하지 않는다", () => {
    expect(() => makeStore().record("ghost", ENTRY)).not.toThrow();
    expect(fs.existsSync(path.dirname(fileOf("ghost")))).toBe(false);
  });

  it("S-03 크기 상한을 넘으면 돌리고 백업은 둘까지", () => {
    const store = makeStore({ maxBytes: 1_000 });
    for (let i = 0; i < 60; i++) store.record("alpha", { ...ENTRY, address: `a.com/${i}` });
    expect(fs.statSync(fileOf("alpha")).size).toBeLessThanOrEqual(1_000);
    expect(fs.existsSync(`${fileOf("alpha")}.1`)).toBe(true);
    expect(fs.existsSync(`${fileOf("alpha")}.2`)).toBe(true);
    expect(fs.existsSync(`${fileOf("alpha")}.3`)).toBe(false);
  });

  it("S-04 돌린 뒤 recent 는 현재 → 백업 순으로 새것부터, 최대 limit 줄", () => {
    const store = makeStore({ maxBytes: 1_000 });
    for (let i = 0; i < 20; i++) store.record("alpha", { ...ENTRY, address: `a.com/${i}` });
    expect(fs.existsSync(`${fileOf("alpha")}.1`)).toBe(true);
    const recent = store.recent("alpha", 12);
    expect(recent.map((l) => l.address)).toEqual(Array.from({ length: 12 }, (_, i) => `a.com/${19 - i}`));
  });

  it("S-05 쓰기가 실패하면 throw 없이 browser.visit_record_failed 한 건, 주소는 로그에 없다", () => {
    fs.writeFileSync(fileOf("alpha"), "");
    const append = failFsCalls(fs, "appendFileSync", (p) => p === fileOf("alpha"));
    try {
      expect(() => makeStore().record("alpha", { ...ENTRY, address: "secret.example/path" })).not.toThrow();
    } finally {
      append.restore();
    }
    const failed = events("browser.visit_record_failed");
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed)).not.toContain("secret.example");
  });

  it("계약 밖 줄(제어문자 주소)은 적지 않고 실패로 남긴다", () => {
    makeStore().record("alpha", { ...ENTRY, address: "a\nb" });
    expect(fs.existsSync(fileOf("alpha"))).toBe(false);
    expect(events("browser.visit_record_failed")).toHaveLength(1);
  });

  it("S-06 깨진 줄·다음 판(v:4) 줄은 건너뛰고 나머지를 새것부터 — 다음 판 줄은 깨진 줄이 아니라 더 새 줄로 따로 센다 (T-1737)", () => {
    const store = makeStore();
    store.record("alpha", { ...ENTRY, address: "a.com/1" });
    fs.appendFileSync(fileOf("alpha"), '{"torn\n');
    fs.appendFileSync(fileOf("alpha"), `${JSON.stringify({ v: 4, at: "x" })}\n`);
    store.record("alpha", { ...ENTRY, address: "a.com/2" });
    expect(store.recent("alpha", 30).map((l) => l.address)).toEqual(["a.com/2", "a.com/1"]);
    expect(events("browser_visits.bad_lines")).toEqual([expect.objectContaining({ skipped: 1 })]);
    expect(events("browser_visits.newer_lines")).toEqual([expect.objectContaining({ count: 1 })]);
  });

  describe("파일에 걸친 limit 과 깨진 줄 셈 (T-1546)", () => {
    const visit = (address: string) => JSON.stringify({ v: 1, at: "2026-11-26T00:00:00.000Z", ...ENTRY, address });
    const writeLines = (file: string, lines: string[]) => fs.writeFileSync(file, `${lines.join("\n")}\n`);

    it("본체가 limit 보다 적으면 백업의 최신 줄로 정확히 limit 까지 채운다", () => {
      writeLines(fileOf("alpha"), [visit("m/1")]);
      writeLines(`${fileOf("alpha")}.1`, [visit("b/1"), visit("b/2"), visit("b/3")]);
      expect(makeStore().recent("alpha", 3).map((l) => l.address)).toEqual(["m/1", "b/3", "b/2"]);
    });

    it("본체 끝쪽만으로 limit 을 채우면 앞쪽·백업의 깨진 줄은 세지 않는다", () => {
      writeLines(fileOf("alpha"), ["{torn", visit("m/1"), visit("m/2")]);
      writeLines(`${fileOf("alpha")}.1`, ["{torn-backup", visit("b/1")]);
      expect(makeStore().recent("alpha", 2).map((l) => l.address)).toEqual(["m/2", "m/1"]);
      expect(events("browser_visits.bad_lines")).toHaveLength(0);
    });

    it("본체·백업의 깨진 줄은 합쳐 경고 한 번(skipped 2)", () => {
      writeLines(fileOf("alpha"), ["{torn", visit("m/1")]);
      writeLines(`${fileOf("alpha")}.1`, ["{torn-backup", visit("b/1")]);
      expect(makeStore().recent("alpha", 30).map((l) => l.address)).toEqual(["m/1", "b/1"]);
      const warns = events("browser_visits.bad_lines");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ level: "warn", projectId: "alpha", skipped: 2 });
    });
  });

  describe("줄 판 (T-1737)", () => {
    const at = "2026-11-26T00:00:00.000Z";
    const writeLines = (file: string, lines: string[]) => fs.writeFileSync(file, `${lines.join("\n")}\n`);
    const newer = JSON.stringify({ v: 4, at, address: "future/1", kind: "new" });

    it("T-1737 B1 v 없는 줄은 1판으로 읽는다", () => {
      writeLines(fileOf("alpha"), [JSON.stringify({ at, ...ENTRY, address: "m/1" })]);
      expect(makeStore().recent("alpha", 30).map((l) => l.address)).toEqual(["m/1"]);
      expect(events("browser_visits.bad_lines")).toHaveLength(0);
    });

    it("T-1737 B2 다음 판(v:4) 줄은 bad_lines 에 섞이지 않고 newer_lines(count 1)", () => {
      writeLines(fileOf("alpha"), [JSON.stringify({ v: 1, at, ...ENTRY, address: "m/1" }), newer]);
      expect(makeStore().recent("alpha", 30).map((l) => l.address)).toEqual(["m/1"]);
      expect(events("browser_visits.bad_lines")).toHaveLength(0);
      expect(events("browser_visits.newer_lines")).toEqual([
        expect.objectContaining({ level: "warn", projectId: "alpha", count: 1 }),
      ]);
    });

    it("T-1737 B3 더 새 줄은 limit 셈에 들지 않고, 셈은 파일을 합친다", () => {
      const visit = (address: string) => JSON.stringify({ v: 1, at, ...ENTRY, address });
      writeLines(fileOf("alpha"), [visit("m/1"), newer]);
      writeLines(`${fileOf("alpha")}.1`, [visit("b/1"), newer]);
      expect(makeStore().recent("alpha", 2).map((l) => l.address)).toEqual(["m/1", "b/1"]);
      expect(events("browser_visits.newer_lines")).toEqual([expect.objectContaining({ count: 2 })]);
    });

    it("T-1737 B4 새로 쓰는 줄은 지금 판(v:3 — T-1942)", () => {
      makeStore().record("alpha", ENTRY);
      const written = JSON.parse(fs.readFileSync(fileOf("alpha"), "utf-8").trim()) as Record<string, unknown>;
      expect(written["v"]).toBe(3);
    });

    it("T-1942 N2 답 없음 줄은 3판으로 적히고 그대로 읽힌다", () => {
      makeStore().record("alpha", { ...ENTRY, outcome: "blocked", reason: "no-answer" });
      expect(JSON.parse(fs.readFileSync(fileOf("alpha"), "utf-8"))).toMatchObject({ v: 3, reason: "no-answer" });
      expect(makeStore().recent("alpha", 1).map((l) => l.reason)).toEqual(["no-answer"]);
      expect(events("browser.visit_record_failed")).toHaveLength(0);
      expect(events("browser_visits.bad_lines")).toHaveLength(0);
    });

    it("T-1942 N3 1·2·3판이 섞인 본체와 백업을 모두 읽는다 — 옛 user-denied 는 그대로, 파일도 그대로", () => {
      const press = { kind: "button", label: "다음", by: "session" };
      const main = [
        { at, ...ENTRY, address: "m/0" },
        { v: 1, at, ...ENTRY, address: "m/1", outcome: "blocked", reason: "other-site" },
        { v: 2, at, ...ENTRY, address: "m/2", outcome: "blocked", reason: "user-denied" },
        { v: 2, at, ...ENTRY, window: "logged-in", address: "m/3", outcome: "pressed", press },
        { v: 3, at, ...ENTRY, address: "m/4", outcome: "blocked", reason: "no-answer" },
      ];
      writeLines(fileOf("alpha"), main.map((line) => JSON.stringify(line)));
      writeLines(`${fileOf("alpha")}.1`, [JSON.stringify({ v: 2, at, ...ENTRY, address: "b/1" })]);
      const contents = () => [fileOf("alpha"), `${fileOf("alpha")}.1`].map((file) => fs.readFileSync(file, "utf-8"));
      const before = contents();
      const lines = makeStore().recent("alpha", 30);
      expect(lines.map((l) => [l.address, l.outcome, l.reason])).toEqual([
        ["m/4", "blocked", "no-answer"],
        ["m/3", "pressed", undefined],
        ["m/2", "blocked", "user-denied"],
        ["m/1", "blocked", "other-site"],
        ["m/0", "opened", undefined],
        ["b/1", "opened", undefined],
      ]);
      expect(lines[1]?.press).toEqual(press);
      expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
      expect(contents()).toEqual(before);
    });

    it("PM-29 1판 줄과 2판 누르기 줄이 섞인 파일을 모두 읽는다 — 1판은 읽을 때만 올린다 (T-1859 C35)", () => {
      const pressed = JSON.stringify({
        v: 2,
        at,
        ...ENTRY,
        window: "logged-in",
        address: "m/2",
        outcome: "pressed",
        press: { kind: "button", label: "다음", by: "session" },
      });
      writeLines(fileOf("alpha"), [JSON.stringify({ v: 1, at, ...ENTRY, address: "m/1" }), JSON.stringify({ at, ...ENTRY, address: "m/0" }), pressed]);
      const before = fs.readFileSync(fileOf("alpha"), "utf-8");
      const lines = makeStore().recent("alpha", 30);
      expect(lines.map((l) => [l.address, l.outcome])).toEqual([
        ["m/2", "pressed"],
        ["m/0", "opened"],
        ["m/1", "opened"],
      ]);
      expect(lines[0]?.press).toEqual({ kind: "button", label: "다음", by: "session" });
      expect(events("browser_visits.bad_lines")).toHaveLength(0);
      expect(fs.readFileSync(fileOf("alpha"), "utf-8")).toBe(before);
    });
  });

  it("S-07 파일이 없으면 빈 목록, 경고 없음", () => {
    expect(makeStore().recent("alpha", 30)).toEqual([]);
    expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
  });

  it("시각은 주입한 시계의 ISO", () => {
    makeStore({ now: () => new Date("2026-11-25T01:02:03.000Z") }).record("alpha", ENTRY);
    expect(makeStore().recent("alpha", 1)[0]?.at).toBe("2026-11-25T01:02:03.000Z");
  });
});

describe("접속 기록의 낮은 판 줄을 읽을 때 올린다 (T-1755)", () => {
  const at = "2026-11-26T00:00:00.000Z";
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

  /** 1판은 주소를 `url` 에, 2판은 `address` 에 둔다. 지금 파서는 1판 모양을 거절한다. `url: "boom"` 이면 단계가 던진다. */
  const lineFormat = jsonLineFormat<VisitLine>({
    version: 2,
    steps: {
      1: (raw) => {
        if (!isObject(raw)) return raw;
        if (raw.url === "boom") throw new Error("SECRET-LINE");
        const { url, ...rest } = raw;
        return { ...rest, v: 2, address: url };
      },
    },
    parse: (value) => {
      const { v: _v, ...rest } = isObject(value) ? value : {};
      return isVisitLine(rest) ? { ok: true, value: rest } : { ok: false, issues: [] };
    },
  });
  const v1 = (url: string) => {
    const { address: _address, ...rest } = ENTRY;
    return JSON.stringify({ v: 1, at, ...rest, url });
  };
  const boom = v1("boom");
  const put = (file: string, ...lines: string[]) => fs.writeFileSync(file, lines.map((raw) => `${raw}\n`).join(""));
  const makeV2Store = () => new VisitLogStore({ visitsFile: fileOf, logger, lineFormat });
  const addresses = (limit: number) => makeV2Store().recent("alpha", limit).map((l) => l.address);

  function putBoth() {
    put(fileOf("alpha"), v1("m/1"), boom);
    put(`${fileOf("alpha")}.1`, v1("b/1"), boom);
  }

  it("T-1755 VL1 본체·백업을 올려 읽고 못 올린 줄은 합쳐 older_lines 한 번(count 2)", () => {
    putBoth();
    expect(addresses(30)).toEqual(["m/1", "b/1"]);
    expect(logger.snapshot()).toEqual([
      expect.objectContaining({ level: "warn", event: "browser_visits.older_lines", projectId: "alpha", count: 2 }),
    ]);
  });

  it("T-1755 VL2 못 올린 줄은 limit 을 차지하지 않는다", () => {
    putBoth();
    expect(addresses(2)).toEqual(["m/1", "b/1"]);
  });

  it("T-1755 VL3 limit 을 채운 뒤의 못 올린 줄은 세지 않는다", () => {
    put(fileOf("alpha"), boom, v1("m/1"), v1("m/2"));
    put(`${fileOf("alpha")}.1`, boom);
    expect(addresses(2)).toEqual(["m/2", "m/1"]);
    expect(events("browser_visits.older_lines")).toEqual([]);
  });

  it("T-1755 OL1 단계의 오류 문장은 로그에 없다", () => {
    putBoth();
    addresses(30);
    expect(events("browser_visits.older_lines")).toHaveLength(1);
    expect(JSON.stringify(logger.snapshot())).not.toContain("SECRET-LINE");
  });

  it("T-1755 BY1 recent 는 파일과 폴더를 바꾸지 않는다", () => {
    putBoth();
    const dir = path.dirname(fileOf("alpha"));
    const snapshot = () => fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf-8")]);
    const before = snapshot();
    expect(addresses(30)).toHaveLength(2);
    expect(snapshot()).toEqual(before);
  });

  it("T-1755 WV3 쓰는 줄의 판은 형식의 판과 같다", () => {
    makeStore().record("alpha", ENTRY);
    const written: unknown = JSON.parse(fs.readFileSync(fileOf("alpha"), "utf-8"));
    expect(isObject(written) ? (written.v ?? 1) : undefined).toBe(VISIT_LINES.version);
  });
});
