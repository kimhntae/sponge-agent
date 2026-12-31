// T-2430 A2~A6·C6~C8·D5~D7·E1·E3·H9 — 목록과 두 저장소를 묶은 `StoredSecrets`, 전용 파일 구현.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecretPlace, SecretStore } from "../../../src/contracts/secrets/secret-store.js";
import { dataLayout, type DataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { openStoredSecrets } from "../../../src/platform/secrets/open-stored-secrets.js";
import { SecretList } from "../../../src/platform/secrets/secret-list.js";
import { StoredSecrets, type SecretHealth } from "../../../src/platform/secrets/stored-secrets.js";
import { FakeSecurity, leaks } from "../../helpers/fake-security.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const NAME = "provider.anthropic";
const REF = { name: NAME, alias: "default" };
const V1 = "FAKE-SECRET-one";
const V2 = "FAKE-SECRET-two";

let dir: string;
let layout: DataLayout;
let security: FakeSecurity;
let logger: InMemoryStructuredLogger;
beforeEach(() => {
  dir = makeTempDir("stored-secrets-");
  layout = dataLayout(dir);
  fs.mkdirSync(layout.stateDir, { recursive: true });
  security = new FakeSecurity();
  logger = new InMemoryStructuredLogger();
});
afterEach(() => cleanupDir(dir));

const open = () => openStoredSecrets({ layout, runSecurity: security.run, logger });
const json = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
const mode = (file: string) => fs.statSync(file).mode & 0o777;

describe("저장 형식 (T-2430 A)", () => {
  it.each(["file", "keychain"] as const)("A2 넣은 뒤 목록에는 이름·별명·자리·시각만 있다 (%s)", async (place) => {
    expect(await open().save(REF, V1, place)).toEqual({ ok: true });
    const list = json(layout.secretListFile);
    expect(list).toEqual({ version: 1, secrets: [{ ...REF, place, savedAt: expect.any(String) as string }] });
    expect(leaks(fs.readFileSync(layout.secretListFile, "utf-8"), V1)).toBe(false);
    if (place === "file") expect(json(layout.secretValuesFile)).toEqual({ version: 1, values: [{ ...REF, value: V1 }] });
    else expect(fs.existsSync(layout.secretValuesFile)).toBe(false);
    expect(await open().read(NAME)).toEqual({ kind: "found", value: V1 });
  });

  it("A3 다른 별명의 항목은 쓰이지 않지만 남는다", async () => {
    const work = { name: NAME, alias: "work", place: "file", savedAt: "2026-12-29T00:00:00.000Z" };
    fs.writeFileSync(layout.secretListFile, JSON.stringify({ version: 1, secrets: [work] }));
    expect(await open().read(NAME)).toEqual({ kind: "none" });
    await open().save(REF, V1, "file");
    expect(json(layout.secretListFile)["secrets"]).toContainEqual(work);
    expect(await open().read(NAME)).toEqual({ kind: "found", value: V1 });
  });

  it.each(['{"version":1,"values":[', '{"version":2,"values":[]}'])("A4 값 파일이 %s 면 읽기는 못 읽음, 넣기는 실패, 파일은 그대로", async (broken) => {
    await open().save(REF, V1, "file");
    fs.writeFileSync(layout.secretValuesFile, broken);
    expect((await open().read(NAME)).kind).toBe("unreadable");
    const saved = await open().save(REF, V2, "file");
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.reason).toContain(layout.secretValuesFile);
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).toBe(broken);
  });

  it("A5 깨진 목록은 옆으로 옮기고 새로 쓴다", async () => {
    fs.writeFileSync(layout.secretListFile, "{ broken");
    const saved = await open().save(REF, V1, "file");
    expect(saved.ok && saved.movedAside !== undefined && fs.readFileSync(saved.movedAside, "utf-8")).toBe("{ broken");
    expect(await open().read(NAME)).toEqual({ kind: "found", value: V1 });
  });

  it("Q5 새 버전이 쓴 목록은 덮어쓰지 않는다", async () => {
    const newer = '{"version":2,"secrets":[]}';
    fs.writeFileSync(layout.secretListFile, newer);
    expect((await open().save(REF, V1, "file")).ok).toBe(false);
    expect(fs.readFileSync(layout.secretListFile, "utf-8")).toBe(newer);
  });
});

describe("중간에 실패해도 (T-2430 A6)", () => {
  /** 메모리 저장소. `fail` 에 넣은 일은 실패한다. */
  class MemoryStore implements SecretStore {
    readonly values = new Map<string, string>();
    readonly fail = new Set<"read" | "write" | "remove">();
    constructor(readonly place: SecretPlace) {}
    async read() {
      if (this.fail.has("read")) return { kind: "unreadable" as const, reason: "x" };
      const value = this.values.get(NAME);
      return value === undefined ? { kind: "missing" as const } : { kind: "found" as const, value };
    }
    async write(_ref: unknown, value: string) {
      if (this.fail.has("write")) return { ok: false as const, reason: "x" };
      this.values.set(NAME, value);
      return { ok: true as const };
    }
    async remove() {
      if (this.fail.has("remove")) return { ok: false as const, reason: "x" };
      this.values.delete(NAME);
      return { ok: true as const };
    }
  }
  function build() {
    const stores = { keychain: new MemoryStore("keychain"), file: new MemoryStore("file") };
    const list = new SecretList(layout.secretListFile);
    return { stores, list, secrets: new StoredSecrets({ list, stores }) };
  }
  const placeOf = (list: SecretList) => {
    const read = list.read();
    return read.kind === "ok" ? read.entries[0]?.place : "unreadable";
  };

  it("A6 쓰기·되읽기가 실패하면 목록은 그대로다", async () => {
    for (const step of ["write", "read"] as const) {
      const { stores, list, secrets } = build();
      stores.file.fail.add(step);
      expect((await secrets.save(REF, V1, "file")).ok, step).toBe(false);
      expect(placeOf(list), step).toBeUndefined();
    }
  });

  it("A6 자리 바꾸기: 새 자리에 못 쓰면 옛 값이 남고, 옛 자리를 못 지우면 새 값이 쓰인다", async () => {
    const { stores, list, secrets } = build();
    await secrets.save(REF, V1, "file");
    stores.keychain.fail.add("write");
    expect((await secrets.save(REF, V2, "keychain")).ok).toBe(false);
    expect([placeOf(list), stores.file.values.get(NAME)]).toEqual(["file", V1]);

    stores.keychain.fail.clear();
    stores.file.fail.add("remove");
    expect(await secrets.save(REF, V2, "keychain")).toEqual({ ok: true, leftIn: "file" });
    expect(placeOf(list)).toBe("keychain");
    expect(await secrets.read(NAME)).toEqual({ kind: "found", value: V2 });

    await secrets.save(REF, V1, "file");
    expect(stores.keychain.values.size).toBe(0);
  });

  it("A6 지우기: 실패하면 목록이 남고, 값이 이미 없으면 목록에서 지운다", async () => {
    const { stores, list, secrets } = build();
    await secrets.save(REF, V1, "file");
    const read = list.read();
    const entry = read.kind === "ok" ? read.entries[0]! : undefined!;
    stores.file.fail.add("remove");
    expect((await secrets.remove(entry)).ok).toBe(false);
    expect(placeOf(list)).toBe("file");
    stores.file.fail.clear();
    stores.file.values.clear();
    expect((await secrets.remove(entry)).ok).toBe(true);
    expect(placeOf(list)).toBeUndefined();
    expect(await secrets.read(NAME)).toEqual({ kind: "none" });
  });
});

describe("전용 파일의 권한 (T-2430 C7)", () => {
  it("C7 결과는 0600 — 0644 로 열려 있던 파일도, 쓰는 중간의 임시 파일도", async () => {
    await open().save(REF, V1, "file");
    expect([mode(layout.secretValuesFile), mode(layout.secretListFile)]).toEqual([0o600, 0o600]);
    fs.chmodSync(layout.secretValuesFile, 0o644);
    const modes: number[] = [];
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      modes.push(mode(String(from)));
      rename(from, to);
    });
    try {
      await open().save(REF, V2, "file");
    } finally {
      spy.mockRestore();
    }
    expect(modes.length).toBeGreaterThan(0);
    expect(new Set(modes)).toEqual(new Set([0o600]));
    expect(mode(layout.secretValuesFile)).toBe(0o600);
  });

  it.skipIf(process.getuid?.() === 0)("C7 쓰기가 실패하면 옛 내용이 온전하고 이유에 값이 없다", async () => {
    await open().save(REF, V1, "file");
    const before = fs.readFileSync(layout.secretValuesFile, "utf-8");
    fs.chmodSync(layout.stateDir, 0o500);
    try {
      const saved = await open().save(REF, V2, "file");
      expect(saved.ok).toBe(false);
      expect(leaks(JSON.stringify(saved), V2)).toBe(false);
    } finally {
      fs.chmodSync(layout.stateDir, 0o700);
    }
    expect(fs.readFileSync(layout.secretValuesFile, "utf-8")).toBe(before);
  });
});

describe("읽기 (T-2430 C6·C8·D·E·G·H9)", () => {
  it("C8 링크로 연 데이터 폴더도 같은 키체인 항목이다", async () => {
    await open().save(REF, V1, "keychain");
    const link = path.join(makeTempDir("stored-secrets-link-"), "link");
    fs.symlinkSync(dir, link);
    try {
      const viaLink = openStoredSecrets({ layout: dataLayout(link), runSecurity: security.run });
      expect(await viaLink.read(NAME)).toEqual({ kind: "found", value: V1 });
    } finally {
      cleanupDir(path.dirname(link));
    }
  });

  it("E1 목록 파일이 없으면 저장소를 부르지 않고 파일도 만들지 않는다", async () => {
    const secrets = open();
    expect(await secrets.read(NAME)).toEqual({ kind: "none" });
    await secrets.recheck();
    expect(security.calls).toHaveLength(0);
    expect(fs.readdirSync(layout.stateDir)).toEqual([]);
    expect(logger.snapshot()).toEqual([]);
  });

  it("E3 목록에 있는 이름만 저장소를 부른다", async () => {
    await open().save(REF, V1, "keychain");
    const before = security.reads;
    const secrets = open();
    await Promise.all([secrets.read(NAME), secrets.read("provider.openai"), secrets.read("telegram.bot-token")]);
    expect(security.reads - before).toBe(1);
  });

  it("D5 못 읽음은 기억하지 않는다 — 풀리면 다음 읽기가 값을 준다", async () => {
    await open().save(REF, V1, "keychain");
    const secrets = open();
    security.locked = true;
    expect((await secrets.read(NAME)).kind).toBe("unreadable");
    security.locked = false;
    expect(await secrets.read(NAME)).toEqual({ kind: "found", value: V1 });
  });

  it("D6·G1 한 번 읽은 값은 잠겨도 쓰이고, 다시 넣으면 새 값을 읽는다", async () => {
    await open().save(REF, V1, "keychain");
    const secrets = open();
    await secrets.read(NAME);
    const reads = security.reads;
    security.locked = true;
    expect(await secrets.read(NAME)).toEqual({ kind: "found", value: V1 });
    expect(security.reads).toBe(reads);
    security.locked = false;
    await new Promise((resolve) => setTimeout(resolve, 2));
    // 다른 프로세스(`sponge secret set`)가 넣은 것과 같다.
    await open().save(REF, V2, "keychain");
    expect(await secrets.read(NAME)).toEqual({ kind: "found", value: V2 });
  });

  it("D7 깨진 목록은 '안 씀'이 아니라 못 읽음이고, 상태가 바뀔 때만 기록한다", async () => {
    fs.writeFileSync(layout.secretListFile, "{ broken");
    const secrets = open();
    expect(await secrets.read(NAME)).toMatchObject({ kind: "unreadable", listUnreadable: true });
    await secrets.read(NAME);
    expect(secrets.lastHealth().listReadable).toBe(false);
    fs.rmSync(layout.secretListFile);
    await secrets.recheck();
    expect(secrets.lastHealth().listReadable).toBe(true);
    expect(logger.snapshot().map((line) => line.event)).toEqual(["secrets.list_unreadable", "secrets.list_readable_again"]);
  });

  it("H9·C6 알림은 이름마다 상태가 바뀔 때 한 번이고, 기록 어디에도 값이 없다", async () => {
    const telegram = { name: "telegram.bot-token", alias: "default" };
    await open().save(REF, V1, "keychain");
    await open().save(telegram, V2, "keychain");
    const secrets = open();
    const heard: [string, SecretHealth][] = [];
    security.locked = true;
    await secrets.recheck();
    secrets.connect((name, health) => heard.push([name, health]));
    await secrets.recheck();
    await secrets.recheck();
    expect(heard).toEqual([[NAME, "unreadable"], [telegram.name, "unreadable"]]);
    security.locked = false;
    await secrets.recheck();
    expect(heard.slice(2)).toEqual([[NAME, "found"], [telegram.name, "found"]]);
    security.items.clear();
    await new Promise((resolve) => setTimeout(resolve, 2));
    new SecretList(layout.secretListFile).put({ ...REF, place: "keychain" });
    expect(await secrets.read(NAME)).toEqual({ kind: "missing" });
    expect(heard.slice(4)).toEqual([[NAME, "missing"]]);
    const events = logger.snapshot().map((line) => line.event);
    expect(events.filter((event) => event === "secrets.unreadable")).toHaveLength(2);
    expect(leaks(JSON.stringify(logger.snapshot()), V1) || leaks(JSON.stringify(logger.snapshot()), V2)).toBe(false);
  });
});
