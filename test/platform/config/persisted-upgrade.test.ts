import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNewerParse, newerFormatOf, persistedFormat, type PersistedUpgrade } from "../../../src/contracts/persisted-format.js";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import type { PersistedFileEntry, ProjectWhere } from "../../../src/platform/config/persisted-format-scan.js";
import { upgradeBackupPath, upgradeOlderFormatFiles } from "../../../src/platform/config/persisted-upgrade.js";
import { makeLogger, type MockLogger } from "../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const V2 = Type.Object({ version: Type.Literal(2), items: Type.Array(Type.String()) }, { additionalProperties: false });
const toV2 = (raw: unknown): unknown => ({ ...(typeof raw === "object" && raw !== null ? raw : {}), version: 2 });
const upgrade: PersistedUpgrade = { steps: { 1: toV2 }, fits: (raw) => Value.Check(V2, raw) };

let dataDir: string;
let layout: DataLayout;
let logger: MockLogger;

beforeEach(() => {
  dataDir = makeTempDir("persisted-upgrade-");
  layout = dataLayout(dataDir);
  logger = makeLogger();
});
afterEach(() => {
  for (const dir of [layout.projectStatesDir, layout.stateDir]) {
    if (fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
  }
  cleanupDir(dataDir);
});

const thingFile = (): string => path.join(layout.stateDir, "thing.json");
const globalEntry = (withUpgrade: PersistedUpgrade | undefined): PersistedFileEntry<DataLayout> => ({
  fileOf: () => thingFile(),
  newerOf: (raw) => newerFormatOf(V2, raw),
  ...(withUpgrade ? { upgrade: withUpgrade } : {}),
});
const projectEntry: PersistedFileEntry<ProjectWhere> = {
  fileOf: ({ state }) => path.join(state.dir, "thing.json"),
  newerOf: (raw) => newerFormatOf(V2, raw),
  upgrade,
};

const write = (file: string, value: unknown, mode = 0o600): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
};
const bytes = (file: string): string => fs.readFileSync(file, "utf-8");
const events = (level: "warn" | "info", event: string): Record<string, unknown>[] =>
  logger[level].mock.calls.filter((call) => call[0] === event).map((call) => call[1] as Record<string, unknown>);
const run = (entry: PersistedFileEntry<DataLayout>, project: PersistedFileEntry<ProjectWhere>[] = []): void =>
  upgradeOlderFormatFiles({ layout, logger, tables: { global: [entry], project } });
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("upgradeOlderFormatFiles — 기동 때 옛 판 파일을 한 번 옮긴다 (T-1732)", () => {
  it("T-1732 UR-1 옮기는 단계가 없는 종류의 옛 판은 그대로 두고 까닭을 남긴다", () => {
    write(thingFile(), { version: 1, items: [] });
    const before = bytes(thingFile());
    run(globalEntry(undefined));
    expect(bytes(thingFile())).toBe(before);
    expect(fs.existsSync(upgradeBackupPath(thingFile(), 1))).toBe(false);
    expect(events("warn", "persisted.upgrade.failed")).toEqual([
      { file: "thing.json", from: 1, to: 2, reason: expect.stringContaining("no upgrade") },
    ]);
    expect(events("info", "persisted.upgrade.done")).toEqual([]);
  });

  it("T-1732 UR-2 사본을 남기고 현재 판으로 고쳐 쓴다 — 권한 유지", () => {
    write(thingFile(), { version: 1, items: ["a"] }, 0o600);
    const before = bytes(thingFile());
    run(globalEntry(upgrade));
    const backup = `${thingFile()}.v1.bak`;
    expect(bytes(backup)).toBe(before);
    const after: unknown = JSON.parse(bytes(thingFile()));
    expect(newerFormatOf(V2, after)).toBeUndefined();
    expect(after).toEqual({ version: 2, items: ["a"] });
    expect(fs.statSync(thingFile()).mode & 0o777).toBe(0o600);
    expect(events("info", "persisted.upgrade.done")).toEqual([{ file: "thing.json", from: 1, to: 2 }]);
    expect(events("warn", "persisted.upgrade.failed")).toEqual([]);
  });

  it("T-1732 UR-3 같은 이름 사본이 있으면 덮지 않고 멈춘다", () => {
    write(thingFile(), { version: 1, items: [] });
    write(upgradeBackupPath(thingFile(), 1), "earlier copy");
    const before = bytes(thingFile());
    run(globalEntry(upgrade));
    expect(bytes(thingFile())).toBe(before);
    expect(bytes(upgradeBackupPath(thingFile(), 1))).toBe("earlier copy");
    expect(events("warn", "persisted.upgrade.failed")).toHaveLength(1);
    expect(events("info", "persisted.upgrade.done")).toEqual([]);
  });

  it("T-1732 UR-4 옮긴 결과가 현재 판에 맞지 않으면 원본 그대로", () => {
    write(thingFile(), { version: 1, items: [] });
    const before = bytes(thingFile());
    run(globalEntry({ steps: { 1: (raw) => raw }, fits: upgrade.fits }));
    expect(bytes(thingFile())).toBe(before);
    const backup = upgradeBackupPath(thingFile(), 1);
    if (fs.existsSync(backup)) expect(bytes(backup)).toBe(before);
    expect(events("warn", "persisted.upgrade.failed")).toHaveLength(1);
  });

  it.each([
    ["현재 판", { version: 2, items: [] }],
    ["더 새 판", { version: 3, items: [] }],
    ["깨진 파일", "{ not json"],
  ])("T-1732 UR-5 %s 은 건드리지 않는다", (_label, value) => {
    write(thingFile(), value);
    const before = bytes(thingFile());
    run(globalEntry(upgrade));
    expect(bytes(thingFile())).toBe(before);
    expect(fs.readdirSync(layout.stateDir).filter((f) => f.endsWith(".bak"))).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("T-1732 UR-5 없는 파일도 건드리지 않는다", () => {
    run(globalEntry(upgrade));
    expect(fs.existsSync(thingFile())).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("T-1732 UR-6 두 번째 실행은 아무것도 바꾸지 않는다", () => {
    write(thingFile(), { version: 1, items: [] });
    run(globalEntry(upgrade));
    const after = bytes(thingFile());
    const backup = bytes(upgradeBackupPath(thingFile(), 1));
    const logged = logger.info.mock.calls.length + logger.warn.mock.calls.length;
    run(globalEntry(upgrade));
    expect(bytes(thingFile())).toBe(after);
    expect(bytes(upgradeBackupPath(thingFile(), 1))).toBe(backup);
    expect(logger.info.mock.calls.length + logger.warn.mock.calls.length).toBe(logged);
  });

  it("T-1732 UR-7a 데이터 폴더가 없으면 아무 일도 없다 — 로그도 없다", () => {
    expect(() => upgradeOlderFormatFiles({ layout, logger })).not.toThrow();
    expect(() => run(globalEntry(upgrade), [projectEntry])).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(fs.existsSync(layout.stateDir)).toBe(false);
  });

  it.skipIf(isRoot)("T-1732 UR-7b 프로젝트 폴더 목록을 못 읽으면 실패를 남기고 계속한다", () => {
    write(path.join(layout.projectState("p").dir, "thing.json"), { version: 1, items: [] });
    fs.chmodSync(layout.projectStatesDir, 0o000);
    expect(() => run(globalEntry(upgrade), [projectEntry])).not.toThrow();
    expect(events("warn", "persisted.upgrade.failed").length).toBeGreaterThanOrEqual(1);
    fs.chmodSync(layout.projectStatesDir, 0o755);
    expect(JSON.parse(bytes(path.join(layout.projectState("p").dir, "thing.json")))).toEqual({ version: 1, items: [] });
  });

  it.skipIf(isRoot)("T-1732 UR-8 쓸 수 없는 폴더면 원본 그대로 두고 실패를 남긴다", () => {
    write(thingFile(), { version: 1, items: [] });
    const before = bytes(thingFile());
    fs.chmodSync(layout.stateDir, 0o500);
    run(globalEntry(upgrade));
    fs.chmodSync(layout.stateDir, 0o755);
    expect(bytes(thingFile())).toBe(before);
    expect(events("warn", "persisted.upgrade.failed")).toHaveLength(1);
    expect(events("info", "persisted.upgrade.done")).toEqual([]);
  });

  it("T-1732 UR-9 프로젝트 폴더의 옛 판도 같은 규칙으로 옮긴다 — 로그에 프로젝트 이름이 없다", () => {
    const file = path.join(layout.projectState("secret-name").dir, "thing.json");
    write(file, { version: 1, items: [] });
    run(globalEntry(upgrade), [projectEntry]);
    expect(JSON.parse(bytes(file))).toEqual({ version: 2, items: [] });
    expect(fs.existsSync(upgradeBackupPath(file, 1))).toBe(true);
    expect(events("info", "persisted.upgrade.done")).toEqual([{ file: "thing.json", from: 1, to: 2 }]);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("secret-name");
  });
});

/** 이름이 한도에 가까워 사본(255바이트)은 만들어지고 쓰기의 임시 파일(더 긴 이름)만 실패한다. */
const LONG_NAME = `${"t".repeat(243)}.json`;
const raw = (file: string): Buffer => fs.readFileSync(file);
const inode = (file: string): number => fs.statSync(file).ino;
const allLogs = (): string =>
  JSON.stringify([logger.info, logger.warn, logger.error, logger.debug, logger.log].map((level) => level.mock.calls));
const failures = (): Record<string, unknown>[] => events("warn", "persisted.upgrade.failed");
const done = (): Record<string, unknown>[] => events("info", "persisted.upgrade.done");
const EEXIST_REASON = "copy to thing.json.v1.bak refused: EEXIST";
const entryFor = (name: string): PersistedFileEntry<DataLayout> => ({
  ...globalEntry(upgrade),
  fileOf: () => path.join(layout.stateDir, name),
});
const projectEntryFor = (name: string): PersistedFileEntry<ProjectWhere> => ({
  ...projectEntry,
  fileOf: ({ state }) => path.join(state.dir, name),
});
/** 전역 파일은 없고 프로젝트 파일만 본다. */
const runProject = (name: string): void => run(entryFor("absent.json"), [projectEntryFor(name)]);
/** `node:fs` 의 함수를 바꾼 채 실행하고 반드시 되돌린다. */
const withSpy = (spy: { mockRestore: () => void }, body: () => void): void => {
  syncBuiltinESMExports();
  try {
    body();
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
};

describe("표지 없는 옛 파일도 옮긴다 (T-1766)", () => {
  const OptV2 = Type.Object(
    { version: Type.Optional(Type.Literal(2)), items: Type.Array(Type.String()) },
    { additionalProperties: false },
  );
  const format = persistedFormat(OptV2);
  const entryWith = (step: (value: unknown) => unknown): PersistedFileEntry<DataLayout> => ({
    fileOf: () => thingFile(),
    newerOf: (value) => {
      const read = format.parse(value);
      return isNewerParse(read) ? read.newer : undefined;
    },
    upgrade: { steps: { 1: step }, fits: (value) => format.parse(value).ok },
  });

  it.each([
    ["모양이 맞음", { items: ["a"] }],
    ["은퇴한 칸이 있음", { items: ["a"], retired: 1 }],
  ])("T-1766 UR-10 표지 없는 값을 한 번 옮긴다 — %s", (_label, value) => {
    write(thingFile(), value);
    const before = raw(thingFile());
    const entry = entryWith(() => ({ version: 2, items: ["a"] }));
    run(entry);
    expect(JSON.parse(bytes(thingFile()))).toEqual({ version: 2, items: ["a"] });
    expect(raw(upgradeBackupPath(thingFile(), 1)).equals(before)).toBe(true);
    expect(done()).toHaveLength(1);
    const after = raw(thingFile());
    const logs = allLogs();
    run(entry);
    expect(raw(thingFile()).equals(after)).toBe(true);
    expect(allLogs()).toBe(logs);
  });

  it("T-1766 UR-10 단계가 표지를 적지 않으면 파일도 폴더도 그대로다", () => {
    write(thingFile(), { items: ["a"] });
    const before = raw(thingFile());
    run(entryWith((value) => value));
    expect(raw(thingFile()).equals(before)).toBe(true);
    expect(fs.readdirSync(layout.stateDir)).toEqual(["thing.json"]);
    expect(failures()).toHaveLength(1);
    expect(done()).toEqual([]);
  });
});

describe("내용이 같은 사본이 이미 있으면 옮기기를 잇는다 (T-1767)", () => {
  const backup = (): string => upgradeBackupPath(thingFile(), 1);
  const expectStopped = (): void => {
    expect(done()).toEqual([]);
    expect(failures()).toEqual([{ file: "thing.json", from: 1, to: 2, reason: EEXIST_REASON }]);
  };

  it("T-1767 UR-11 사본에서 cp 로 되돌린 파일이 다음 기동에 옮겨진다", () => {
    write(thingFile(), { version: 1, items: ["a"] });
    const before = raw(thingFile());
    run(globalEntry(upgrade));
    const copyInode = inode(backup());
    fs.copyFileSync(backup(), thingFile());
    run(globalEntry(upgrade));
    expect(JSON.parse(bytes(thingFile()))).toEqual({ version: 2, items: ["a"] });
    expect(fs.statSync(thingFile()).mode & 0o777).toBe(0o600);
    expect(inode(backup())).toBe(copyInode);
    expect(raw(backup()).equals(before)).toBe(true);
    expect(done()).toHaveLength(2);
    expect(failures()).toEqual([]);
    const after = raw(thingFile());
    const logs = allLogs();
    run(globalEntry(upgrade));
    expect(raw(thingFile()).equals(after)).toBe(true);
    expect(allLogs()).toBe(logs);
  });

  it.each([
    ["한 글자만 다름", '{"version":1,"items":["b"]}'],
    ["공백만 다름", '{"version":1, "items":["a"]}'],
  ])("T-1767 UR-12 내용이 다른 사본이면 멈추고 둘 다 그대로다 — %s", (_label, copy) => {
    write(thingFile(), '{"version":1,"items":["a"]}');
    write(backup(), copy);
    const before = raw(thingFile());
    run(globalEntry(upgrade));
    expect(raw(thingFile()).equals(before)).toBe(true);
    expect(raw(backup()).equals(Buffer.from(copy))).toBe(true);
    expectStopped();
  });

  it("T-1767 UR-13 UTF-8 로 읽으면 같아도 바이트가 다르면 옮기지 않는다", () => {
    const withByte = (byte: number): Buffer =>
      Buffer.concat([Buffer.from('{"version":1,"items":["'), Buffer.from([byte]), Buffer.from('"]}')]);
    write(thingFile(), "");
    fs.writeFileSync(thingFile(), withByte(0xff));
    fs.writeFileSync(backup(), withByte(0xfe));
    run(globalEntry(upgrade));
    expect(raw(thingFile()).equals(withByte(0xff))).toBe(true);
    expect(raw(backup()).equals(withByte(0xfe))).toBe(true);
    expect(done()).toEqual([]);
  });

  it("T-1767 UR-14 복사 직전에 생긴 다른 사본도 덮지 않는다", () => {
    write(thingFile(), { version: 1, items: ["a"] });
    const before = raw(thingFile());
    const realCopy = fs.copyFileSync.bind(fs);
    const spy = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, flags) => {
      fs.writeFileSync(to, "racing copy");
      realCopy(from, to, flags);
    });
    withSpy(spy, () => {
      run(globalEntry(upgrade));
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(raw(thingFile()).equals(before)).toBe(true);
    expect(bytes(backup())).toBe("racing copy");
    expectStopped();
  });

  it.each([
    ["원본을 가리키는 링크", () => thingFile(), false],
    ["바이트가 같은 다른 파일의 링크", () => path.join(layout.stateDir, "twin.json"), true],
    ["대상이 없는 링크", () => path.join(layout.stateDir, "nowhere.json"), false],
  ])("T-1767 UR-15 링크는 사본이 아니다 — %s", (_label, targetOf, makeTwin) => {
    write(thingFile(), { version: 1, items: ["a"] });
    const before = raw(thingFile());
    const target = targetOf();
    if (makeTwin) fs.writeFileSync(target, before);
    fs.symlinkSync(target, backup());
    run(globalEntry(upgrade));
    expect(raw(thingFile()).equals(before)).toBe(true);
    expect(fs.readlinkSync(backup())).toBe(target);
    expectStopped();
  });

  it("T-1767 UR-15 폴더는 사본이 아니다", () => {
    write(thingFile(), { version: 1, items: ["a"] });
    const before = raw(thingFile());
    fs.mkdirSync(backup());
    run(globalEntry(upgrade));
    expect(raw(thingFile()).equals(before)).toBe(true);
    expect(fs.lstatSync(backup()).isDirectory()).toBe(true);
    expectStopped();
  });

  it("T-1767 UR-16 원본의 하드링크는 옮긴 뒤에도 옛 바이트를 지킨다", () => {
    write(thingFile(), { version: 1, items: ["a"] });
    const before = raw(thingFile());
    fs.linkSync(thingFile(), backup());
    run(globalEntry(upgrade));
    expect(JSON.parse(bytes(thingFile()))).toEqual({ version: 2, items: ["a"] });
    expect(raw(backup()).equals(before)).toBe(true);
    expect(done()).toHaveLength(1);
  });

  it.skipIf(isRoot)("T-1767 UR-16 읽을 수 없는 사본이면 던지지 않고 멈춘다", () => {
    write(thingFile(), { version: 1, items: ["a"] });
    const before = raw(thingFile());
    fs.writeFileSync(backup(), before);
    fs.chmodSync(backup(), 0o000);
    try {
      expect(() => run(globalEntry(upgrade))).not.toThrow();
    } finally {
      fs.chmodSync(backup(), 0o600);
    }
    expect(raw(thingFile()).equals(before)).toBe(true);
    expect(raw(backup()).equals(before)).toBe(true);
    expect(done()).toEqual([]);
    expect(failures()).toHaveLength(1);
    expect(failures()[0]?.reason).toMatch(/^copy to thing\.json\.v1\.bak refused: [A-Z_]+$/);
  });

  it("T-1767 UR-17 쓰기가 실패해도 전부터 있던 사본은 지우지 않는다", () => {
    const file = path.join(layout.stateDir, LONG_NAME);
    write(file, { version: 1, items: ["a"] });
    const before = raw(file);
    const copy = upgradeBackupPath(file, 1);
    fs.writeFileSync(copy, before);
    const copyInode = inode(copy);
    run(entryFor(LONG_NAME));
    expect(raw(file).equals(before)).toBe(true);
    expect(inode(copy)).toBe(copyInode);
    expect(raw(copy).equals(before)).toBe(true);
    expect(failures()).toEqual([{ file: LONG_NAME, from: 1, to: 2, reason: "write failed: ENAMETOOLONG" }]);
    expect(events("warn", "persisted.upgrade.copy_left")).toEqual([]);
    expect(done()).toEqual([]);
  });

  it("T-1767 UR-18 쓰기가 실패하면 이번에 만든 사본은 지운다", () => {
    const file = path.join(layout.stateDir, LONG_NAME);
    write(file, { version: 1, items: ["a"] });
    const before = raw(file);
    run(entryFor(LONG_NAME));
    expect(raw(file).equals(before)).toBe(true);
    expect(fs.readdirSync(layout.stateDir)).toEqual([LONG_NAME]);
    expect(failures()).toEqual([{ file: LONG_NAME, from: 1, to: 2, reason: "write failed: ENAMETOOLONG" }]);
    expect(done()).toEqual([]);
  });
});

describe("실패 로그에 경로가 없다 (T-1768)", () => {
  const secretFile = (name: string): string => path.join(layout.projectState("secret-name").dir, name);
  const expectNoPath = (): void => {
    expect(allLogs()).not.toContain("secret-name");
    expect(allLogs()).not.toContain(dataDir);
  };

  it("T-1768 UR-19 프로젝트 파일의 사본 거절 — 오류 종류만 싣는다", () => {
    write(secretFile("thing.json"), { version: 1, items: ["a"] });
    write(upgradeBackupPath(secretFile("thing.json"), 1), "earlier copy");
    runProject("thing.json");
    expect(failures()).toEqual([{ file: "thing.json", from: 1, to: 2, reason: EEXIST_REASON }]);
    expectNoPath();
  });

  it("T-1768 UR-19 프로젝트 파일의 쓰기 실패 — 오류 종류만 싣는다", () => {
    write(secretFile(LONG_NAME), { version: 1, items: ["a"] });
    runProject(LONG_NAME);
    expect(failures()).toEqual([{ file: LONG_NAME, from: 1, to: 2, reason: "write failed: ENAMETOOLONG" }]);
    expectNoPath();
  });

  it.skipIf(isRoot)("T-1768 UR-20 쓸 수 없는 폴더", () => {
    write(thingFile(), { version: 1, items: [] });
    fs.chmodSync(layout.stateDir, 0o500);
    run(globalEntry(upgrade));
    fs.chmodSync(layout.stateDir, 0o755);
    expect(failures().map((entry) => entry.reason)).toEqual(["copy to thing.json.v1.bak refused: EACCES"]);
    expectNoPath();
  });

  it.skipIf(isRoot)("T-1768 UR-20 목록을 못 읽는 프로젝트 폴더", () => {
    write(secretFile("thing.json"), { version: 1, items: [] });
    fs.chmodSync(layout.projectStatesDir, 0o000);
    runProject("thing.json");
    fs.chmodSync(layout.projectStatesDir, 0o755);
    expect(failures()).toContainEqual({ reason: "cannot list the state folders: EACCES" });
    expectNoPath();
  });

  it("T-1768 UR-21 만든 사본을 못 지우면 copy_left 에 오류 종류만 싣는다", () => {
    const file = secretFile(LONG_NAME);
    write(file, { version: 1, items: ["a"] });
    const before = raw(file);
    const copy = upgradeBackupPath(file, 1);
    const realRemove = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === copy) throw Object.assign(new Error(`EPERM: operation not permitted, rm '${copy}'`), { code: "EPERM" });
      realRemove(target, options);
    });
    withSpy(spy, () => {
      runProject(LONG_NAME);
      expect(spy).toHaveBeenCalledWith(copy, expect.anything());
    });
    expect(raw(copy).equals(before)).toBe(true);
    expect(failures()).toHaveLength(1);
    expect(events("warn", "persisted.upgrade.copy_left")).toEqual([{ file: LONG_NAME, reason: "EPERM" }]);
    expectNoPath();
  });

  it("T-1768 UR-22 code 가 없는 오류는 unknown 으로만 싣는다", () => {
    write(secretFile("thing.json"), { version: 1, items: ["a"] });
    const before = raw(secretFile("thing.json"));
    const spy = vi.spyOn(fs, "copyFileSync").mockImplementation((from) => {
      throw new Error(`cannot copy ${String(from)}`);
    });
    withSpy(spy, () => {
      runProject("thing.json");
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(raw(secretFile("thing.json")).equals(before)).toBe(true);
    expect(fs.existsSync(upgradeBackupPath(secretFile("thing.json"), 1))).toBe(false);
    expect(failures().map((entry) => entry.reason)).toEqual(["copy to thing.json.v1.bak refused: unknown"]);
    expectNoPath();
  });
});
