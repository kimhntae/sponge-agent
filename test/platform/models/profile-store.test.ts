import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { makeTempDir } from "../../helpers/temp-dir.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

/** TTL 0: every read goes to the file, so a test sees what reached the disk, not the cache. */
function makeTempStore(): { store: ProfileStore; dir: string; storePath: string } {
  const dir = makeTempDir("sponge-profile-store-");
  const storePath = path.join(dir, "profiles.json");
  const store = new ProfileStore(storePath, { cacheTtlMs: 0 });
  return { store, dir, storePath };
}

describe("ProfileStore — 영속", () => {
  it("C-7 쓴 상태를 같은 경로의 새 인스턴스가 그대로 읽는다", async () => {
    const { store, storePath } = makeTempStore();
    store.markFailure("p1", "unknown");
    await vi.waitFor(() => {
      const reopened = new ProfileStore(storePath);
      expect(reopened.getState("p1")).toEqual(store.getState("p1"));
      expect(reopened.getState("p1").errorCount).toBe(1);
    });
  });
});

describe("ProfileStore — 상태 조회", () => {
  it("알 수 없는 프로파일 → 기본 상태 반환", () => {
    const { store } = makeTempStore();
    const state = store.getState("p1");
    expect(state.profileId).toBe("p1");
    expect(state.errorCount).toBe(0);
    expect(state.cooldownUntil).toBeUndefined();
  });
});

/** Polls the file until it holds the given profile — a success on a fresh profile leaves the state at the default. */
async function writtenToFile(storePath: string, id: string): Promise<void> {
  await vi.waitFor(() => {
    const data = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, unknown>;
    expect(data[id]).toBeDefined();
  });
}

describe("ProfileStore — 성공 표시", () => {
  it("errorCount 초기화", async () => {
    const { store, storePath } = makeTempStore();
    store.markSucceeded("p1");
    await writtenToFile(storePath, "p1");

    const state = store.getState("p1");
    expect(state.errorCount).toBe(0);
    expect(state.cooldownUntil).toBeUndefined();
  });

  it("T1357-01 실패 두 번 뒤 성공하면 errorCount 0·쿨다운 해제·가용", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unknown");
    store.markFailure("p1", "unknown");
    await vi.waitFor(() => expect(store.getState("p1").errorCount).toBe(2));
    expect(store.isAvailable("p1")).toBe(false);

    store.markSucceeded("p1");
    await vi.waitFor(() => expect(store.getState("p1").errorCount).toBe(0));
    expect(store.getState("p1").cooldownUntil).toBeUndefined();
    expect(store.isAvailable("p1")).toBe(true);
  });

  it("T1357-02 성공해도 billingCooldownUntil 은 남는다", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "billing");
    await vi.waitFor(() => expect(store.getState("p1").errorCount).toBe(1));
    const billingUntil = store.getState("p1").billingCooldownUntil;
    expect(billingUntil).toBeGreaterThan(Date.now());

    store.markSucceeded("p1");
    await vi.waitFor(() => expect(store.getState("p1").errorCount).toBe(0));
    expect(store.getState("p1").billingCooldownUntil).toBe(billingUntil);
  });
});

describe("ProfileStore — 실패 표시", () => {
  it("errorCount 증가 및 cooldownUntil 설정", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unknown");
    await new Promise((r) => setTimeout(r, 20));

    const state = store.getState("p1");
    expect(state.errorCount).toBe(1);
    expect(state.cooldownUntil).toBeGreaterThan(Date.now());
  });

  it("unavailable(5xx·과부하) 실패는 billing이 아닌 일반 cooldownUntil을 설정한다", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unavailable");
    // 쓰기는 비동기 큐라 디스크에 반영될 때까지 폴링한다(고정 대기는 부하에서 플레이크 — 2026-10-03 AC-10 교훈)
    await vi.waitFor(() => {
      expect(store.getState("p1").errorCount).toBe(1);
    });

    const state = store.getState("p1");
    expect(state.cooldownUntil).toBeGreaterThan(Date.now());
    expect(state.billingCooldownUntil).toBeUndefined();
  });

  it("billing 실패 시 billingCooldownUntil 설정", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "billing");
    await new Promise((r) => setTimeout(r, 20));

    const state = store.getState("p1");
    expect(state.billingCooldownUntil).toBeGreaterThan(Date.now());
  });

  it("지수 백오프: 3회 실패 → 25분 쿨다운", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unknown");
    store.markFailure("p1", "unknown");
    store.markFailure("p1", "unknown");
    await new Promise((r) => setTimeout(r, 30));

    const state = store.getState("p1");
    expect(state.errorCount).toBe(3);
    // 25 min window: cooldownUntil ≈ now + 25min
    const remaining = (state.cooldownUntil ?? 0) - Date.now();
    expect(remaining).toBeGreaterThan(24 * 60_000);
    expect(remaining).toBeLessThan(26 * 60_000);
  });
});

describe("ProfileStore — 사용 가능 여부", () => {
  it("새 프로파일 → true 반환", () => {
    const { store } = makeTempStore();
    expect(store.isAvailable("p1")).toBe(true);
  });

  it("쿨다운 중 → false 반환", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unknown");
    await new Promise((r) => setTimeout(r, 20));
    expect(store.isAvailable("p1")).toBe(false);
  });
});

describe("ProfileStore — 가용성 정렬", () => {
  it("사용 가능한 프로파일을 쿨다운 프로파일 앞에 배치", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unknown"); // put p1 in cooldown
    await new Promise((r) => setTimeout(r, 20));

    const sorted = store.sortByAvailability(["p1", "p2"]);
    expect(sorted[0]).toBe("p2"); // p2 available, p1 in cooldown
    expect(sorted[1]).toBe("p1");
  });

  it("사용 가능한 프로파일끼리는 받은 순서를 그대로 둔다 (최근 사용 이력과 무관)", async () => {
    const { store, storePath } = makeTempStore();

    store.markSucceeded("c");
    await writtenToFile(storePath, "c");
    store.markSucceeded("a");
    await writtenToFile(storePath, "a");

    // a succeeded last, c first; the received order wins either way.
    expect(store.sortByAvailability(["a", "b", "c"])).toEqual(["a", "b", "c"]);
    expect(store.sortByAvailability(["c", "a", "b"])).toEqual(["c", "a", "b"]);
  });

  it("preferred가 쿨다운 중이 아니면 round-robin과 무관하게 항상 맨 앞에 고정", async () => {
    const { store } = makeTempStore();

    store.markSucceeded("p2"); // p2가 먼저 쓰여서 round-robin상 우선순위가 더 높음(덜 최근)
    await new Promise((r) => setTimeout(r, 20));
    store.markSucceeded("p1"); // preferred, 방금 막 사용됨 — round-robin만이면 뒤로 밀림
    await new Promise((r) => setTimeout(r, 20));

    // preferred="p1"을 주면 방금 썼어도 attempt 1로 고정된다.
    const sorted = store.sortByAvailability(["p1", "p2"], "p1");
    expect(sorted).toEqual(["p1", "p2"]);
  });

  it("preferred가 쿨다운 중이어도 attempt 1로 고정한다 (명시 선택 > 가용성)", async () => {
    const { store } = makeTempStore();
    store.markFailure("p1", "unknown"); // p1을 쿨다운 상태로
    await new Promise((r) => setTimeout(r, 20));

    // preferred 없이 호출하면 쿨다운인 p1은 뒤로 (기존 동작 유지).
    expect(store.sortByAvailability(["p1", "p2"])[0]).toBe("p2");
    // preferred="p1"을 주면 쿨다운이어도 head — primary가 회복되면 다음 run이 여기서 성공.
    const sorted = store.sortByAvailability(["p1", "p2"], "p1");
    expect(sorted[0]).toBe("p1");
    expect(sorted[1]).toBe("p2");
  });

  it("pinDuringCooldown:false — preferred가 가용이면 head, cooldown이면 양보", async () => {
    const { store } = makeTempStore();
    // p1 가용 상태: config default라도 attempt 1 head.
    expect(
      store.sortByAvailability(["p1", "p2"], "p1", { pinDuringCooldown: false })[0],
    ).toBe("p1");

    store.markFailure("p1", "unknown"); // p1 쿨다운
    await new Promise((r) => setTimeout(r, 20));

    // config default(pinDuringCooldown:false)는 쿨다운이면 attempt 1을 양보 — p2가 먼저.
    const soft = store.sortByAvailability(["p1", "p2"], "p1", { pinDuringCooldown: false });
    expect(soft[0]).toBe("p2");
    expect(soft[1]).toBe("p1");

    // 같은 상태에서 explicit(기본 pinDuringCooldown:true)은 #169대로 head 고정 — 대조.
    expect(store.sortByAvailability(["p1", "p2"], "p1")[0]).toBe("p1");
  });
});

describe("ProfileStore — 쓰기 실패 (원칙 3)", () => {
  it("큐를 오염시키지 않되 실패 사실을 경고로 남긴다", async () => {
    const dir = makeTempDir("sponge-profile-store-fail-");
    // 부모 경로가 파일이라 mkdir이 실패한다.
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x");
    const logger = new InMemoryStructuredLogger();
    const store = new ProfileStore(path.join(blocker, "sub", "profiles.json"), { logger });

    store.markSucceeded("p1");
    await vi.waitFor(() => expect(logger.snapshot().some((e) => e.event === "profile-store.write_failed")).toBe(true));

    expect(logger.snapshot().find((e) => e.event === "profile-store.write_failed")).toMatchObject({ level: "warn" });
  });
});

// ---------------------------------------------------------------------------
// 주입 시계(T-133) — 판정은 `nowMs` 만 본다. 실시계(현재 시각)와 먼 값을 써서 실시계를 읽으면 깨지게 한다.
// ---------------------------------------------------------------------------

describe("ProfileStore — 주입 시계", () => {
  const T0 = 1_000_000;
  const FIRST_COOLDOWN_MS = 60_000; // errorCount 1 → 5^0 분

  type StateFile = Record<string, Record<string, unknown>>;

  function makeClockStore(initial: number, options: { cacheTtlMs?: number } = {}) {
    const dir = makeTempDir("sponge-profile-store-clock-");
    const storePath = path.join(dir, "profiles.json");
    const clock = { t: initial };
    const store = new ProfileStore(storePath, { cacheTtlMs: 0, ...options, nowMs: () => clock.t });
    const readFile = (): StateFile => JSON.parse(fs.readFileSync(storePath, "utf-8")) as StateFile;
    return { store, clock, dir, storePath, readFile };
  }

  /** 쓰기는 비동기 큐라 파일에 반영될 때까지 폴링한다. */
  async function settled(readFile: () => StateFile, ids: string[]): Promise<void> {
    await vi.waitFor(() => {
      const data = readFile();
      for (const id of ids) expect(data[id]).toBeDefined();
    });
  }

  it("PS-01 쿨다운이 지나면 isAvailable 이 다시 참이 된다", async () => {
    const { store, clock, readFile } = makeClockStore(T0);
    store.markFailure("A", "unknown");
    await settled(readFile, ["A"]);

    const until = T0 + FIRST_COOLDOWN_MS;
    expect(store.getState("A").cooldownUntil).toBe(until);
    clock.t = until - 1;
    expect(store.isAvailable("A")).toBe(false);
    clock.t = until + 1;
    expect(store.isAvailable("A")).toBe(true);
  });

  it("PS-02 시계가 0 에서 시작해도 쿨다운이 걸린다", async () => {
    const { store, clock, readFile } = makeClockStore(0);
    store.markFailure("A", "unknown");
    await settled(readFile, ["A"]);

    expect(store.getState("A").cooldownUntil).toBe(FIRST_COOLDOWN_MS);
    expect(clock.t).toBe(0);
    expect(store.isAvailable("A")).toBe(false);
  });

  it("PS-03 markSucceeded 는 주입 시계로 쿨다운이 끝나기 전에도 쿨다운을 푼다", async () => {
    const { store, readFile } = makeClockStore(12_345);
    store.markFailure("A", "unknown");
    await settled(readFile, ["A"]);
    expect(store.isAvailable("A")).toBe(false);

    store.markSucceeded("A");
    await vi.waitFor(() => expect(readFile()["A"]?.["errorCount"]).toBe(0));
    const state = store.getState("A");
    expect(state.errorCount).toBe(0);
    expect(store.isAvailable("A")).toBe(true);
  });

  it("PS-04 sortByAvailability 와 isAvailable 이 같은 주입 시계를 본다", async () => {
    const { store, clock, readFile } = makeClockStore(T0);
    store.markFailure("A", "unknown");
    await settled(readFile, ["A"]);

    const until = T0 + FIRST_COOLDOWN_MS;
    clock.t = until - 1;
    expect(store.isAvailable("A")).toBe(false);
    expect(store.sortByAvailability(["A", "B"])).toEqual(["B", "A"]);

    clock.t = until + 1;
    expect(store.isAvailable("A")).toBe(true);
    // 둘 다 가용이면 입력 순서가 유지된다 — A 는 더 이상 쿨다운 그룹이 아니다.
    expect(store.sortByAvailability(["A", "B"])).toEqual(["A", "B"]);
  });

  it("PS-05 캐시 TTL 이 지나면 파일을 다시 읽는다", () => {
    const { store, clock, storePath } = makeClockStore(T0, { cacheTtlMs: 1000 });
    fs.writeFileSync(storePath, JSON.stringify({ A: { profileId: "A", errorCount: 1 } }), "utf-8");
    expect(store.getState("A").errorCount).toBe(1);

    fs.writeFileSync(storePath, JSON.stringify({ A: { profileId: "A", errorCount: 5 } }), "utf-8");
    clock.t = T0 + 999;
    expect(store.getState("A").errorCount).toBe(1); // TTL 안 — 캐시
    clock.t = T0 + 1001;
    expect(store.getState("A").errorCount).toBe(5); // TTL 밖 — 다시 읽음
  });

  it("T1357-03 PS-06 저장 포맷 — 성공은 lastUsedAt 을 쓰지 않고, 시각 필드 값은 주입 시계에서 온다", async () => {
    const { store, readFile } = makeClockStore(5_000);
    store.markSucceeded("A");
    store.markFailure("B", "unknown");
    await settled(readFile, ["A", "B"]);

    const data = readFile();
    expect(Object.keys(data).sort()).toEqual(["A", "B"]);
    expect(Object.keys(data["A"] ?? {}).sort()).toEqual(["errorCount", "profileId"]);
    expect(Object.keys(data["B"] ?? {}).sort()).toEqual(["cooldownUntil", "errorCount", "profileId"]);
    expect(data["B"]?.["cooldownUntil"]).toBe(5_000 + FIRST_COOLDOWN_MS);
  });

  it("PS-07 nowMs 를 주지 않으면 Date.now 를 쓴다", async () => {
    const { dir } = makeClockStore(0);
    const store = new ProfileStore(path.join(dir, "default-clock.json"), { cacheTtlMs: 0 });
    const before = Date.now();
    store.markFailure("A", "unknown");
    await vi.waitFor(() => {
      expect(store.getState("A").cooldownUntil).toBeGreaterThanOrEqual(before + FIRST_COOLDOWN_MS);
    });
    expect(store.getState("A").cooldownUntil).toBeLessThanOrEqual(Date.now() + FIRST_COOLDOWN_MS);
  });

  it("T1357-04 lastUsedAt 이 든 옛 파일을 경고 없이 읽고, 성공을 쓴 뒤에도 그 값을 그대로 둔다", async () => {
    const logger = new InMemoryStructuredLogger();
    const dir = makeTempDir("sponge-profile-store-legacy-");
    const storePath = path.join(dir, "profiles.json");
    const until = T0 + FIRST_COOLDOWN_MS;
    fs.writeFileSync(
      storePath,
      JSON.stringify({ A: { profileId: "A", errorCount: 2, cooldownUntil: until, lastUsedAt: 999 } }),
      "utf-8",
    );
    const store = new ProfileStore(storePath, { cacheTtlMs: 0, logger, nowMs: () => T0 });

    expect(store.getState("A").errorCount).toBe(2);
    expect(store.isAvailable("A")).toBe(false);
    expect(logger.snapshot().filter((e) => e.event === "profile-store.read_failed")).toHaveLength(0);

    store.markSucceeded("A");
    await vi.waitFor(() => {
      const data = JSON.parse(fs.readFileSync(storePath, "utf-8")) as StateFile;
      expect(data["A"]?.["errorCount"]).toBe(0);
    });
    const data = JSON.parse(fs.readFileSync(storePath, "utf-8")) as StateFile;
    expect(data["A"]?.["cooldownUntil"]).toBeUndefined();
    expect(data["A"]?.["lastUsedAt"]).toBe(999);
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 읽기 실패(T-543 J1) — 파일 없음은 조용히, 읽을 수 없음·손상은 경고 1회(TTL 동안 캐시)
// ---------------------------------------------------------------------------

describe("ProfileStore — 읽기 실패 (T-543)", () => {
  const T0 = 1_000_000;

  function makeLoggedStore(options: { cacheTtlMs?: number } = {}) {
    const dir = makeTempDir("sponge-profile-store-read-");
    const storePath = path.join(dir, "profiles.json");
    const clock = { t: T0 };
    const logger = new InMemoryStructuredLogger();
    const store = new ProfileStore(storePath, {
      logger,
      nowMs: () => clock.t,
      ...(options.cacheTtlMs !== undefined ? { cacheTtlMs: options.cacheTtlMs } : {}),
    });
    const readFailures = () => logger.snapshot().filter((e) => e.event === "profile-store.read_failed");
    return { store, dir, storePath, clock, logger, readFailures };
  }

  it("J1-1 파일이 없으면 기본 상태이고 경고가 없다", () => {
    const { store, logger, readFailures } = makeLoggedStore();
    expect(store.getState("p1")).toEqual({ profileId: "p1", errorCount: 0 });
    expect(readFailures()).toHaveLength(0);
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });

  it("J1-2 손상된 JSON 이면 기본 상태를 돌려주고 read_failed 를 경고로 남긴다", () => {
    const { store, storePath, readFailures } = makeLoggedStore();
    fs.writeFileSync(storePath, "{not json", "utf-8");

    expect(() => store.getState("p1")).not.toThrow();
    expect(store.getState("p1")).toEqual({ profileId: "p1", errorCount: 0 });
    const failures = readFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", path: storePath });
    expect(typeof failures[0]?.["error"]).toBe("string");
  });

  it("J1-3 TTL 안에서는 여러 번 조회해도 경고는 1건이다", () => {
    const { store, storePath, readFailures } = makeLoggedStore();
    fs.writeFileSync(storePath, "{not json", "utf-8");

    for (let i = 0; i < 3; i++) {
      store.getState("p1");
      store.isAvailable("p1");
      store.sortByAvailability(["p1", "p2"]);
    }
    expect(readFailures()).toHaveLength(1);
  });

  it("J1-4 TTL 이 지나면 파일을 다시 읽는다 — 손상 그대로면 경고 2건째, 고치면 고친 값", () => {
    const { store, storePath, clock, readFailures } = makeLoggedStore({ cacheTtlMs: 1000 });
    fs.writeFileSync(storePath, "{not json", "utf-8");
    store.getState("A");
    expect(readFailures()).toHaveLength(1);

    clock.t = T0 + 1001;
    store.getState("A");
    expect(readFailures()).toHaveLength(2);

    fs.writeFileSync(storePath, JSON.stringify({ A: { profileId: "A", errorCount: 3 } }), "utf-8");
    clock.t = T0 + 2002;
    expect(store.getState("A").errorCount).toBe(3);
    expect(readFailures()).toHaveLength(2);
  });

  it("J1-5 경로가 디렉터리이면(ENOENT 가 아닌 읽기 실패) 기본 상태와 경고 1건", () => {
    const { store, storePath, readFailures } = makeLoggedStore();
    fs.mkdirSync(storePath);

    expect(store.getState("p1")).toEqual({ profileId: "p1", errorCount: 0 });
    expect(readFailures()).toHaveLength(1);
    expect(readFailures()[0]).toMatchObject({ level: "warn", path: storePath });
  });

  it("J1-6 손상 파일에서 저장하면 원본을 격리본으로 옮긴 뒤 유효 JSON 에 이번 갱신분만 담는다 (T-1229)", async () => {
    const { store, dir, storePath } = makeLoggedStore();
    fs.writeFileSync(storePath, "{not json", "utf-8");
    expect(store.getState("p1")).toEqual({ profileId: "p1", errorCount: 0 });
    // A lookup alone does not move the file (D3).
    expect(fs.readFileSync(storePath, "utf-8")).toBe("{not json");

    store.markFailure("p1", "unknown");
    await vi.waitFor(() => {
      const content = fs.readFileSync(storePath, "utf-8");
      expect(() => JSON.parse(content) as unknown).not.toThrow();
    });

    const data = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(["p1"]);
    expect(data["p1"]).toMatchObject({ profileId: "p1", errorCount: 1 });
    expect(fs.readdirSync(dir).filter((name) => name.includes(".corrupt"))).toEqual([`profiles.json.corrupt-${T0}`]);
    expect(fs.readFileSync(`${storePath}.corrupt-${T0}`, "utf-8")).toBe("{not json");

    // The next write finds a good file: no second copy.
    store.markSucceeded("p1");
    await vi.waitFor(() => {
      const next = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, { errorCount: number }>;
      expect(next["p1"]?.errorCount).toBe(0);
    });
    expect(fs.readdirSync(dir).filter((name) => name.includes(".corrupt"))).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("SI-2 읽을 수 없는 파일에는 쓰지 않는다 — write_refused, 원본 그대로", async () => {
    const { store, dir, storePath, logger } = makeLoggedStore();
    fs.writeFileSync(storePath, JSON.stringify({ p1: { profileId: "p1", errorCount: 2 } }), "utf-8");
    const before = fs.readFileSync(storePath, "utf-8");
    fs.chmodSync(storePath, 0o000);
    try {
      store.markFailure("p1", "unknown");
      await vi.waitFor(() => expect(logger.snapshot().some((e) => e.event === "profile-store.write_refused")).toBe(true));
    } finally {
      fs.chmodSync(storePath, 0o600);
    }
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(fs.readdirSync(dir).filter((name) => name.includes(".corrupt"))).toEqual([]);
  });

  it("T555-D3-08 JSON 은 맞지만 모양이 틀린 파일은 손상 파일과 같은 길 — 기본 상태 + read_failed 1건", () => {
    const { store, storePath, readFailures } = makeLoggedStore();
    fs.writeFileSync(storePath, JSON.stringify({ p1: { profileId: "p1", errorCount: "3" } }), "utf-8");

    expect(store.getState("p1")).toEqual({ profileId: "p1", errorCount: 0 });
    store.getState("p1");
    store.isAvailable("p1");
    const failures = readFailures();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", path: storePath });
  });
});

describe("ProfileStore — 쓰기 실패 횟수 (T-1582)", () => {
  function makeStore(storePath: string) {
    const logger = new InMemoryStructuredLogger();
    const store = new ProfileStore(storePath, { logger, cacheTtlMs: 0, nowMs: () => 1_000_000 });
    const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
    return { store, logger, events };
  }

  it("PSW-01 새 저장소는 0, 성공한 쓰기는 세지 않는다", async () => {
    const dir = makeTempDir("sponge-profile-store-psw01-");
    const storePath = path.join(dir, "profiles.json");
    const { store } = makeStore(storePath);
    expect(store.getWriteErrorCount()).toBe(0);
    store.markFailure("p1", "unknown");
    store.markSucceeded("p2");
    store.markFailure("p2", "rate_limit");
    await vi.waitFor(() => {
      const data = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, { errorCount: number }>;
      expect(data["p2"]?.errorCount).toBe(1);
    });
    expect(store.getWriteErrorCount()).toBe(0);
  });

  it("PSW-02 쓸 수 없는 자리에 쓰면 쓰기마다 1 — write_failed 경고는 그대로, 큐는 이어서 돈다", async () => {
    const dir = makeTempDir("sponge-profile-store-psw02-");
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x");
    const { store, events } = makeStore(path.join(blocker, "sub", "profiles.json"));

    store.markFailure("p1", "unknown");
    store.markSucceeded("p1");
    await vi.waitFor(() => expect(events("profile-store.write_failed")).toHaveLength(2));
    expect(store.getWriteErrorCount()).toBe(2);
    expect(events("profile-store.write_failed")[0]).toMatchObject({ level: "warn" });

    expect(() => store.markFailure("p1", "unknown")).not.toThrow();
    await vi.waitFor(() => expect(events("profile-store.write_failed")).toHaveLength(3));
    expect(store.getWriteErrorCount()).toBe(3);
  });

  it("PSW-03 손상 파일을 옆으로 옮기고 쓴 저장은 세지 않는다(quarantined)", async () => {
    const dir = makeTempDir("sponge-profile-store-psw03-");
    const storePath = path.join(dir, "profiles.json");
    fs.writeFileSync(storePath, "{not json", "utf-8");
    const { store, events } = makeStore(storePath);

    store.markFailure("p1", "unknown");
    await vi.waitFor(() => expect(events("profile-store.quarantined")).toHaveLength(1));
    await vi.waitFor(() => expect(() => JSON.parse(fs.readFileSync(storePath, "utf-8")) as unknown).not.toThrow());
    expect(store.getWriteErrorCount()).toBe(0);
  });

  it("PSW-04 손상·모양 틀린 파일을 읽기만 하면 세지 않는다(read_failed 는 그대로)", () => {
    const dir = makeTempDir("sponge-profile-store-psw04-");
    const storePath = path.join(dir, "profiles.json");
    fs.writeFileSync(storePath, JSON.stringify({ p1: { profileId: "p1", errorCount: "3" } }), "utf-8");
    const { store, events } = makeStore(storePath);

    expect(store.getState("p1")).toEqual({ profileId: "p1", errorCount: 0 });
    expect(events("profile-store.read_failed")).toHaveLength(1);
    expect(store.getWriteErrorCount()).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("PSW-05 읽을 수 없는 파일이라 거부된 쓰기도 1 — write_refused, 파일 그대로", async () => {
    const dir = makeTempDir("sponge-profile-store-psw05-");
    const storePath = path.join(dir, "profiles.json");
    fs.writeFileSync(storePath, JSON.stringify({ p1: { profileId: "p1", errorCount: 2 } }), "utf-8");
    const before = fs.readFileSync(storePath, "utf-8");
    const { store, events } = makeStore(storePath);
    fs.chmodSync(storePath, 0o000);
    try {
      store.markFailure("p1", "unknown");
      await vi.waitFor(() => expect(events("profile-store.write_refused")).toHaveLength(1));
    } finally {
      fs.chmodSync(storePath, 0o600);
    }
    expect(store.getWriteErrorCount()).toBe(1);
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
  });

  it("PSW-06 실패 뒤 쓰기가 성공해도 횟수는 그대로 — 누적 횟수다", async () => {
    const dir = makeTempDir("sponge-profile-store-psw06-");
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x");
    const storePath = path.join(blocker, "profiles.json");
    const { store, events } = makeStore(storePath);

    store.markFailure("p1", "unknown");
    await vi.waitFor(() => expect(events("profile-store.write_failed")).toHaveLength(1));
    expect(store.getWriteErrorCount()).toBe(1);

    // The parent becomes a folder again, so the next write lands.
    fs.rmSync(blocker);
    fs.mkdirSync(blocker);
    store.markFailure("p1", "unknown");
    await vi.waitFor(() => expect(fs.existsSync(storePath)).toBe(true));
    expect(store.getWriteErrorCount()).toBe(1);
  });
});

describe("ProfileStore — 건넨 쓰기 실패 수 (T-1824)", () => {
  it("SN-S1 건넨 WriteFailureCount 에 세고 getWriteErrorCount 가 같은 값이다", async () => {
    const dir = makeTempDir("sponge-profile-store-sn-");
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x");
    const failures = new WriteFailureCount();
    const store = new ProfileStore(path.join(blocker, "sub", "profiles.json"), { cacheTtlMs: 0, writeFailures: failures });
    store.markFailure("p1", "unknown");
    await vi.waitFor(() => expect(failures.count()).toBe(1));
    expect(store.getWriteErrorCount()).toBe(1);
  });
});

describe("ProfileStore — 마지막 실패 이유 (T-2403)", () => {
  const read = (storePath: string) =>
    JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, Record<string, unknown>>;

  it("P1 실패마다 이유를 새로 쓰고, 성공해도 남기며, 새 인스턴스도 읽는다", async () => {
    const { store, storePath } = makeTempStore();
    store.markFailure("p1", "auth");
    await vi.waitFor(() => expect(read(storePath)["p1"]).toMatchObject({ errorCount: 1, lastFailureReason: "auth" }));
    store.markFailure("p1", "rate_limit");
    await vi.waitFor(() => expect(read(storePath)["p1"]).toMatchObject({ errorCount: 2, lastFailureReason: "rate_limit" }));
    store.markSucceeded("p1");
    await vi.waitFor(() => expect(read(storePath)["p1"]).toMatchObject({ errorCount: 0, lastFailureReason: "rate_limit" }));
    expect(store.isAvailable("p1")).toBe(true);
    expect(new ProfileStore(storePath).getState("p1").lastFailureReason).toBe("rate_limit");
    expect(read(storePath)).not.toHaveProperty("$version");
  });

  it("P1b 분류되지 않은 실패는 앞 이유를 지운다 — 칸 없음이 모름이다", async () => {
    const { store, storePath } = makeTempStore();
    store.markFailure("p1", "auth");
    store.markFailure("p1", "unknown");
    await vi.waitFor(() => expect(read(storePath)["p1"]).toMatchObject({ errorCount: 2 }));
    expect(read(storePath)["p1"]).not.toHaveProperty("lastFailureReason");
  });

  it("P2·P3 이유 칸 없는 옛 파일은 그대로 읽히고, 실패를 더해도 다른 항목과 모르는 칸이 남는다", async () => {
    const dir = makeTempDir("sponge-profile-store-");
    const storePath = path.join(dir, "profiles.json");
    const until = Date.now() + 3_600_000;
    const old = { p1: { profileId: "p1", errorCount: 2, cooldownUntil: until, later: "kept" }, p2: { profileId: "p2", errorCount: 1 } };
    fs.writeFileSync(storePath, JSON.stringify(old));
    const logger = new InMemoryStructuredLogger();
    const store = new ProfileStore(storePath, { cacheTtlMs: 0, logger });
    expect(store.getState("p1")).toEqual(old.p1);
    expect(store.isAvailable("p1")).toBe(false);
    expect(logger.snapshot()).toEqual([]);

    store.markFailure("p1", "auth");
    await vi.waitFor(() => expect(read(storePath)["p1"]).toMatchObject({ errorCount: 3, lastFailureReason: "auth", later: "kept" }));
    expect(read(storePath)["p2"]).toEqual(old.p2);
    expect(fs.readdirSync(dir)).toEqual(["profiles.json"]);
  });
});
