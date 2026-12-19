import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConversationListFiles, JsonMapFiles, SessionStoreFiles } from "../../../../src/platform/config/sessions/store.js";
import { findJsonSyntaxPosition } from "../../../../src/core/text/json-syntax-error.js";
import { BROKEN_JSON_WITH_MARK, JSON_MARK, withQuotingJsonParser } from "../../../helpers/broken-json.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

// ---------------------------------------------------------------------------
// Session store — Promise-chain mutex (concurrent write serialisation)
// ---------------------------------------------------------------------------
describe("세션 store mutex", () => {
  let fixtureRoot = "";
  let caseId = 0;

  async function makeTmpStore(
    initial: Record<string, unknown> = {},
  ): Promise<{ dir: string; storePath: string }> {
    const dir = path.join(fixtureRoot, `case-${caseId++}`);
    await fsPromises.mkdir(dir);
    const storePath = path.join(dir, "sessions.json");
    if (Object.keys(initial).length > 0) {
      await fsPromises.writeFile(storePath, JSON.stringify(initial, null, 2), "utf-8");
    }
    return { dir, storePath };
  }

  beforeAll(async () => {
    fixtureRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), "sponge-store-test-"));
  });

  afterAll(async () => {
    await fsPromises.rm(fixtureRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  let files = new SessionStoreFiles();
  beforeEach(() => {
    files = new SessionStoreFiles();
  });

  // T-122 — 45초 TTL 은 주입한 시계로 판정한다. 밖에서 파일을 덮어써 캐시 적중 여부를 본다.
  describe("TTL 시계 주입", () => {
    const entry = (sessionId: string) => ({ sessionId, updatedAt: 1 });
    const overwrite = (storePath: string, sessionId: string): void => {
      fs.writeFileSync(storePath, JSON.stringify({ k: entry(sessionId) }), "utf-8");
    };

    it("SS-T1 TTL 직전(44_999)에는 캐시된 내용이 나온다", async () => {
      let t = 0;
      const clocked = new SessionStoreFiles(() => t);
      const { storePath } = await makeTmpStore({ k: entry("old") });
      expect(clocked.read(storePath)["k"]?.sessionId).toBe("old");
      overwrite(storePath, "new");
      t = 44_999;
      expect(clocked.read(storePath)["k"]?.sessionId).toBe("old");
    });

    it("SS-T2 TTL 을 넘으면(45_001) 디스크를 다시 읽는다", async () => {
      let t = 0;
      const clocked = new SessionStoreFiles(() => t);
      const { storePath } = await makeTmpStore({ k: entry("old") });
      clocked.read(storePath);
      overwrite(storePath, "new");
      t = 45_001;
      expect(clocked.read(storePath)["k"]?.sessionId).toBe("new");
    });

    it("SS-T3 update 의 저장 시각이 주입 시계로 기록된다", async () => {
      let t = 10_000;
      const clocked = new SessionStoreFiles(() => t);
      const { storePath } = await makeTmpStore({});
      await clocked.update(storePath, (store) => {
        store["k"] = entry("written");
      });
      overwrite(storePath, "outside");
      t = 10_000 + 44_999;
      expect(clocked.read(storePath)["k"]?.sessionId).toBe("written");
      t = 10_000 + 45_001;
      expect(clocked.read(storePath)["k"]?.sessionId).toBe("outside");
    });

    it("SS-T4 update 의 내부 읽기도 주입 시계로 만료를 판정한다", async () => {
      let t = 0;
      const clocked = new SessionStoreFiles(() => t);
      const { storePath } = await makeTmpStore({ k: entry("old") });
      clocked.read(storePath);
      overwrite(storePath, "new");
      t = 45_001;
      let seen: string | undefined;
      await clocked.update(storePath, (store) => {
        seen = store["k"]?.sessionId;
      });
      expect(seen).toBe("new");
    });
  });

  // update 계약: 같은 경로의 호출은 하나씩 돈다 · 실패한 updater 는 자기 Promise 만
  // 거절하고 뒤의 호출을 막지 않는다. 카운터는 SessionEntry 의 seenAt 을 빌려 쓴다.
  describe("같은 store 에 대한 update 직렬화와 실패 격리", () => {
    const KEY = "project:daily:cli:main";
    const yieldTicks = async (): Promise<void> => {
      await Promise.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();
    };
    const runsOnDisk = (storePath: string): number | undefined => {
      return new SessionStoreFiles().read(storePath)[KEY]?.seenAt;
    };
    const increment = (storePath: string) =>
      files.update(storePath, async (store) => {
        const entry = store[KEY];
        if (!entry) throw new Error("fixture entry missing");
        const before = entry.seenAt ?? 0;
        await yieldTicks();
        entry.seenAt = before + 1;
      });
    const failing = (storePath: string, message: string) =>
      files.update(storePath, async () => {
        await Promise.resolve();
        throw new Error(message);
      });

    it("S-01 동시에 건 8건이 한 번에 하나씩 돌고 증가분이 하나도 사라지지 않는다", async () => {
      const { storePath } = await makeTmpStore({ [KEY]: { sessionId: "s1", updatedAt: 1, seenAt: 0 } });
      let active = 0;
      let maxActive = 0;

      await Promise.all(
        Array.from({ length: 8 }, () =>
          files.update(storePath, async (store) => {
            active++;
            maxActive = Math.max(maxActive, active);
            const entry = store[KEY];
            if (!entry) throw new Error("fixture entry missing");
            const before = entry.seenAt ?? 0;
            await yieldTicks();
            entry.seenAt = before + 1;
            active--;
          }),
        ),
      );

      expect(maxActive).toBe(1);
      expect(runsOnDisk(storePath)).toBe(8);
    });

    it("S-02 실패한 호출은 자기 오류로만 거절되고, 뒤에 건 성공 호출은 반영된다", async () => {
      const { storePath } = await makeTmpStore({ [KEY]: { sessionId: "s1", updatedAt: 1, seenAt: 0 } });

      const failures = [0, 1, 2].map((i) => failing(storePath, `fail-${i}`));
      const success = increment(storePath);

      await Promise.all(failures.map((p, i) => expect(p).rejects.toThrow(`fail-${i}`)));
      await expect(success).resolves.toBeUndefined();
      expect(runsOnDisk(storePath)).toBe(1);
    });

    it("S-03 성공·실패가 섞여도 성공한 쓰기만 모두 남는다", async () => {
      const { storePath } = await makeTmpStore({ [KEY]: { sessionId: "s1", updatedAt: 1, seenAt: 0 } });

      const calls = [
        increment(storePath),
        failing(storePath, "mixed-1"),
        increment(storePath),
        failing(storePath, "mixed-2"),
        increment(storePath),
      ];
      const settled = await Promise.allSettled(calls);

      expect(settled.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "rejected", "fulfilled"]);
      expect(runsOnDisk(storePath)).toBe(3);
    });

    it("S-04 실패가 모두 끝난 뒤 새로 건 호출도 막히지 않는다", async () => {
      const { storePath } = await makeTmpStore({ [KEY]: { sessionId: "s1", updatedAt: 1, seenAt: 0 } });

      await Promise.allSettled([0, 1, 2].map((i) => failing(storePath, `fail-${i}`)));
      await expect(increment(storePath)).resolves.toBeUndefined();
      expect(runsOnDisk(storePath)).toBe(1);
    });
  });

  it("파일 없으면 read 가 빈 객체 반환", () => {
    const store = files.read("/nonexistent/path/sessions.json");
    expect(store).toEqual({});
  });

  it("파일 없으면 update 가 store 파일 생성", async () => {
    const { dir } = await makeTmpStore();
    const storePath = path.join(dir, "sessions.json");

    const key = "project:main:new-entry";
    await files.update(storePath, (store) => {
      store[key] = { sessionId: "fresh-id", updatedAt: Date.now() };
    });

    expect(fs.existsSync(storePath)).toBe(true);
    const store = files.read(storePath);
    expect(store[key]?.sessionId).toBe("fresh-id");
  });

  it("JSON 파손 시 .corrupt-<ts> 백업 + 구조화 경고 로그 남김", () => {
    const brokenDir = path.join(fixtureRoot, `case-${caseId++}`);
    fs.mkdirSync(brokenDir, { recursive: true });
    const brokenPath = path.join(brokenDir, "sessions.json");
    fs.writeFileSync(brokenPath, "{not valid json", "utf-8");

    const logger = new InMemoryStructuredLogger();
    const store = files.read(brokenPath, logger);

    expect(store).toEqual({});
    expect(fs.existsSync(brokenPath)).toBe(false);
    const backups = fs.readdirSync(brokenDir).filter((f) => f.includes(".corrupt-"));
    expect(backups.length).toBe(1);

    const entries = logger.snapshot();
    const warnEntry = entries.find((e) => e.event === "session-store.corrupt-reset");
    expect(warnEntry).toBeDefined();
    expect(warnEntry?.storePath).toBe(brokenPath);
    expect(String(warnEntry?.backupPath)).toContain(".corrupt-");
  });
});

describe("conversations.json 의 판 (T-1542)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-conv-newer-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const item = { sessionId: "s1", kind: "owner-direct", createdAt: 1, updatedAt: 1 };

  it("T-1542 더 높은 판은 {} 로 읽고 쓰기를 두 번 모두 newer_format 으로 거부한다 — 옮기지 않고 알리지 않는다", async () => {
    const storePath = path.join(dir, "conversations.json");
    fs.writeFileSync(storePath, JSON.stringify({ version: 2, conversations: { s1: item } }));
    const before = fs.readFileSync(storePath, "utf-8");
    const files = new ConversationListFiles();
    const problems: unknown[] = [];
    expect(files.read(storePath, undefined, (p) => problems.push(p))).toEqual({});
    for (let i = 0; i < 2; i += 1) {
      await expect(files.update(storePath, () => {})).rejects.toMatchObject({ reason: "newer_format" });
    }
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"))).toEqual([]);
    expect(problems).toEqual([]);
  });

  const knownItem = {
    sessionId: "s1",
    createdAt: 1,
    updatedAt: 2,
    origin: { channel: "cli", seat: "project:main:cli:main" },
    kind: "owner-direct",
    preview: "p",
    usage: {
      totalRuns: 0,
      completedRuns: 0,
      failedRuns: 0,
      toolCalls: 0,
      assistantMessages: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
    },
  };
  const corruptCopies = (): string[] => fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"));

  it("T-1628 모르는 최상위 칸은 아는 대화를 읽되 쓰기를 두 번 모두 newer_format 으로 거부한다 — 캐시 적중 뒤에도, 옮기지 않고 알리지 않는다", async () => {
    const storePath = path.join(dir, "conversations.json");
    fs.writeFileSync(storePath, JSON.stringify({ version: 1, conversations: { s1: knownItem }, futureField: 1 }));
    const before = fs.readFileSync(storePath, "utf-8");
    const files = new ConversationListFiles();
    const problems: unknown[] = [];
    expect(files.read(storePath, undefined, (p) => problems.push(p))).toEqual({ s1: knownItem });
    expect(files.read(storePath, undefined, (p) => problems.push(p))).toEqual({ s1: knownItem });
    for (let i = 0; i < 2; i += 1) {
      await expect(files.update(storePath, () => {})).rejects.toMatchObject({ reason: "newer_format" });
    }
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(corruptCopies()).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("T-1628 모르는 최상위 칸이 있는 파일의 틀린 항목은 빼고 읽되 사본을 만들지 않는다 — 쓰지 않으므로", () => {
    const storePath = path.join(dir, "conversations.json");
    const raw = { version: 1, conversations: { s1: knownItem, bad: { sessionId: "x" } }, futureField: 1 };
    fs.writeFileSync(storePath, JSON.stringify(raw));
    const before = fs.readFileSync(storePath, "utf-8");
    const problems: unknown[] = [];
    expect(new ConversationListFiles().read(storePath, undefined, (p) => problems.push(p))).toEqual({ s1: knownItem });
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(corruptCopies()).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("T-1628 모르는 칸이 있어도 봉투가 틀리면 지금처럼 손상으로 옮긴다", () => {
    const storePath = path.join(dir, "conversations.json");
    fs.writeFileSync(storePath, JSON.stringify({ conversations: [], futureField: 1 }));
    expect(new ConversationListFiles().read(storePath)).toEqual({});
    expect(corruptCopies()).toHaveLength(1);
  });

  it("T-1542 판 1·판 없는 파일은 지금처럼 읽고 쓴다", async () => {
    for (const head of [{ version: 1 }, {}]) {
      const storePath = path.join(dir, `c-${Object.keys(head).length}.json`);
      fs.writeFileSync(storePath, JSON.stringify({ ...head, conversations: {} }));
      const files = new ConversationListFiles();
      expect(files.read(storePath)).toEqual({});
      await files.update(storePath, () => {});
      expect(JSON.parse(fs.readFileSync(storePath, "utf-8"))).toEqual({ version: 1, conversations: {} });
    }
  });
});

describe("store 파일 읽기 실패와 경계 검증 (T-247)", () => {
  let dir: string;
  let files = new SessionStoreFiles();
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-session-read-"));
    files = new SessionStoreFiles();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const backupsOf = (): string[] => fs.readdirSync(dir).filter((name) => name.includes(".corrupt-"));

  it("R-01 파일이 없을 때만 새 store 다 — 읽을 수 없는 파일은 빈 store 로 덮이지 않고 오류로 올라간다", async () => {
    // A directory at the store path reads as EISDIR, not ENOENT.
    const storePath = path.join(dir, "sessions.json");
    fs.mkdirSync(storePath);
    expect(() => files.read(storePath)).toThrow();
    await expect(files.update(storePath, (store) => void (store["k"] = { sessionId: "x", updatedAt: 1 }))).rejects.toThrow();
    expect(fs.statSync(storePath).isDirectory()).toBe(true);
  });

  it("R-02 맵이 아닌 내용(배열·null)은 손상으로 보고 .corrupt-<ts> 로 옮긴다", () => {
    for (const [i, body] of ["[]", "null", '"text"'].entries()) {
      const storePath = path.join(dir, `p${i}`, "sessions.json");
      fs.mkdirSync(path.dirname(storePath));
      fs.writeFileSync(storePath, body, "utf-8");
      expect(files.read(storePath)).toEqual({});
      expect(fs.existsSync(storePath)).toBe(false);
    }
  });

  it("R-03 스키마에 안 맞는 항목만 빼고 나머지는 읽는다 — 원본은 .corrupt-<ts> 로 복사해 둔다", () => {
    const storePath = path.join(dir, "sessions.json");
    const good = { sessionId: "s-1", updatedAt: 1, futureField: "kept" };
    fs.writeFileSync(storePath, JSON.stringify({ good, bad: { sessionId: 5 }, worse: "text" }), "utf-8");
    const logger = new InMemoryStructuredLogger();

    const store = files.read(storePath, logger);

    expect(Object.keys(store)).toEqual(["good"]);
    expect(store["good"]).toEqual(good);
    expect(backupsOf().length).toBe(1);
    const original = JSON.parse(fs.readFileSync(path.join(dir, backupsOf()[0] ?? ""), "utf-8")) as Record<string, unknown>;
    expect(Object.keys(original)).toEqual(["good", "bad", "worse"]);
    const warn = logger.snapshot().find((e) => e.event === "session-store.entries-rejected");
    expect(warn?.rejectedKeys).toEqual(["bad", "worse"]);
  });

  it("R-04 같은 파일을 읽는 동안 항목 거부 백업은 한 번만 만든다", () => {
    const storePath = path.join(dir, "sessions.json");
    let t = 0;
    const clocked = new SessionStoreFiles(() => t);
    fs.writeFileSync(storePath, JSON.stringify({ bad: 1 }), "utf-8");
    clocked.read(storePath);
    t = 60_000;
    clocked.read(storePath);
    expect(backupsOf().length).toBe(1);
  });

  it("R-05 백업 이름의 시각은 주입한 시계다", () => {
    const storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(storePath, "{broken", "utf-8");
    new SessionStoreFiles(() => 4242).read(storePath);
    expect(backupsOf()).toEqual(["sessions.json.corrupt-4242"]);
  });

  it("R-06 closedSessions 가 배열이 아니어도 항목은 살아 있다 (읽는 쪽이 parseClosedSessions 로 거른다)", () => {
    const storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(storePath, JSON.stringify({ k: { sessionId: "s", updatedAt: 1, closedSessions: "x" } }), "utf-8");
    expect(files.read(storePath)["k"]?.sessionId).toBe("s");
    expect(backupsOf()).toEqual([]);
  });
});

describe("settle — 대기 중인 쓰기 기다리기", () => {
  let dir: string;
  let files = new SessionStoreFiles();
  beforeEach(() => {
    files = new SessionStoreFiles();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-session-settle-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const onDisk = (storePath: string): Record<string, { sessionId: string }> =>
    JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, { sessionId: string }>;

  it("SS-1 기다리지 않고 넣은 쓰기가 돌아온 시점에 디스크에 있다", async () => {
    const storePath = path.join(dir, "a", "sessions.json");
    void files.update(storePath, (store) => {
      store["project:news:cli:main"] = { sessionId: "s-1", updatedAt: 1 };
    });
    expect(fs.existsSync(storePath)).toBe(false);

    await files.settle(storePath);

    expect(onDisk(storePath)["project:news:cli:main"]?.sessionId).toBe("s-1");
  });

  it("SS-2 대기 중인 쓰기가 없는 경로는 바로 끝난다", async () => {
    await expect(files.settle(path.join(dir, "none", "sessions.json"))).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(dir, "none"))).toBe(false);
  });

  it("SS-3 연달아 넣은 쓰기 3건 중 마지막 것이 디스크에 있고, 실패한 쓰기가 있어도 거절되지 않는다", async () => {
    const storePath = path.join(dir, "b", "sessions.json");
    for (const id of ["s-1", "s-2"]) {
      void files.update(storePath, (store) => {
        store["project:news:cli:main"] = { sessionId: id, updatedAt: 1 };
      });
    }
    const failed = files.update(storePath, () => {
      throw new Error("updater failed");
    });
    void files.update(storePath, (store) => {
      store["project:news:cli:main"] = { sessionId: "s-3", updatedAt: 1 };
    });

    await expect(files.settle(storePath)).resolves.toBeUndefined();

    await expect(failed).rejects.toThrow("updater failed");
    expect(onDisk(storePath)["project:news:cli:main"]?.sessionId).toBe("s-3");
  });
});

describe("settleAll — 모든 경로의 대기 중인 쓰기 (T-1230)", () => {
  let dir: string;
  let files = new SessionStoreFiles();
  beforeEach(() => {
    files = new SessionStoreFiles();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-session-settle-all-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const idOnDisk = (storePath: string): string | undefined =>
    (JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, { sessionId: string }>)["k"]?.sessionId;
  const put = (storePath: string, id: string) =>
    files.update(storePath, (store) => {
      store["k"] = { sessionId: id, updatedAt: 1 };
    });

  it("SA-1 서로 다른 두 경로에 기다리지 않고 넣은 쓰기가 돌아온 시점에 모두 디스크에 있다", async () => {
    const a = path.join(dir, "a", "sessions.json");
    const b = path.join(dir, "b", "sessions.json");
    void put(a, "a-1");
    void put(b, "b-1");
    void put(a, "a-2");
    await files.settleAll();
    expect(idOnDisk(a)).toBe("a-2");
    expect(idOnDisk(b)).toBe("b-1");
  });

  it("SA-2 대기 중인 쓰기가 없으면 바로 끝나고 아무것도 만들지 않는다", async () => {
    await expect(files.settleAll()).resolves.toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("SA-3 기다리는 사이 다른 경로에 새로 넣은 쓰기도 기다린다", async () => {
    const a = path.join(dir, "a", "sessions.json");
    const b = path.join(dir, "b", "sessions.json");
    void files.update(a, async (store) => {
      store["k"] = { sessionId: "a-1", updatedAt: 1 };
      // Queued on another file while the first write is still running.
      void put(b, "b-late");
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await files.settleAll();
    expect(idOnDisk(a)).toBe("a-1");
    expect(idOnDisk(b)).toBe("b-late");
  });

  it("SA-4 실패한 쓰기가 있어도 거절하지 않고, 실패한 호출만 자기 오류로 거절된다", async () => {
    const a = path.join(dir, "a", "sessions.json");
    const failed = files.update(a, () => {
      throw new Error("updater failed");
    });
    void put(a, "a-ok");
    await expect(files.settleAll()).resolves.toBeUndefined();
    await expect(failed).rejects.toThrow("updater failed");
    expect(idOnDisk(a)).toBe("a-ok");
  });

  it("SA-5 settleAll 뒤에도 새 쓰기는 막히지 않는다", async () => {
    const a = path.join(dir, "a", "sessions.json");
    void put(a, "a-1");
    await files.settleAll();
    await put(a, "a-2");
    expect(idOnDisk(a)).toBe("a-2");
  });
});

describe("T-1725 깨진 저장소 파일의 경고는 위치만", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-store-position-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const KINDS = [
    ["sessions.json", "session-store.corrupt-reset", () => new SessionStoreFiles(() => 4242)],
    ["conversations.json", "conversation-list.corrupt-reset", () => new ConversationListFiles(() => 4242)],
  ] as const;

  describe.each(KINDS)("%s", (name, event, make) => {
    it.each(BROKEN_JSON_WITH_MARK)("T-1725 corrupt-reset 의 parseError 는 위치 문장뿐 — %s", (_label, content) => {
      const storePath = path.join(dir, name);
      fs.writeFileSync(storePath, content);
      const logger = new InMemoryStructuredLogger();
      const read = withQuotingJsonParser(() => make().read(storePath, logger));
      expect(read).toEqual({});
      const at = findJsonSyntaxPosition(content)!;
      const warnings = logger.snapshot().filter((e) => e.event === event);
      expect(warnings.map((e) => e["parseError"])).toEqual([`JSON syntax error (line ${at.line}, column ${at.column})`]);
      expect(JSON.stringify(logger.snapshot())).not.toContain(JSON_MARK);
      // The original is moved aside byte for byte, as before.
      expect(fs.existsSync(storePath)).toBe(false);
      expect(fs.readFileSync(`${storePath}.corrupt-4242`, "utf-8")).toBe(content);
    });

    it("T-1725 문법은 맞고 모양이 틀리면 parseError 없이 지금처럼 격리", () => {
      const storePath = path.join(dir, name);
      const content = JSON.stringify([JSON_MARK]);
      fs.writeFileSync(storePath, content);
      const logger = new InMemoryStructuredLogger();
      expect(make().read(storePath, logger)).toEqual({});
      const warnings = logger.snapshot().filter((e) => e.event === event);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toHaveProperty("parseError");
      expect(JSON.stringify(logger.snapshot())).not.toContain(JSON_MARK);
      expect(fs.readFileSync(`${storePath}.corrupt-4242`, "utf-8")).toBe(content);
    });
  });

  it("T-1725 형식 파서가 던지면 문법 오류로 기록하지 않고 파일을 옮기지 않는다", () => {
    const storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(storePath, "{}");
    const files = new JsonMapFiles<unknown>({
      parse: () => {
        throw new Error("boom");
      },
      serialize: (entries) => entries,
      events: { corruptReset: "t.corrupt-reset", entriesRejected: "t.rejected", newerFormat: "t.newer" },
    });
    const logger = new InMemoryStructuredLogger();
    expect(() => files.read(storePath, logger)).toThrow("boom");
    expect(fs.readFileSync(storePath, "utf-8")).toBe("{}");
    expect(fs.readdirSync(dir)).toEqual(["sessions.json"]);
    expect(logger.snapshot()).toEqual([]);
  });
});
