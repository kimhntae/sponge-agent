import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FINISHED_RUN_RETENTION_MS, InMemoryRunStore } from "../../../src/app/agent/run-store.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

describe("인메모리 run store", () => {
  it("대기자는 terminal 스냅샷으로 처리, 스냅샷은 불변 복사본", async () => {
    // The clock sits right after completedAt below, inside the finished-record retention window.
    const store = new InMemoryRunStore({ now: () => "2026-03-15T12:00:02.000Z" });
    const record = store.createRun({
      runId: "run-1",
      sessionId: "session-1",
      sessionKey: normalizeStoreSessionKey("project:main:main"),
      message: "hello",
      acceptedAt: "2026-03-15T12:00:00.000Z",
      abortController: new AbortController(),
    });

    const waited = store.waitForRun("run-1", { timeoutMs: 100 });
    record.status = "complete";
    record.completedAt = "2026-03-15T12:00:01.000Z";
    record.result = { text: "done", attempt: 1, model: "default" };
    store.resolveWaiters(record);

    const snapshot = await waited;
    (snapshot as Record<string, unknown>)["modelTrace"] = [...((snapshot as Record<string, unknown>)["modelTrace"] as string[])];
    ((snapshot as Record<string, unknown>)["modelTrace"] as string[]).push("mutated");

    expect((snapshot as Record<string, unknown>)["status"]).toBe("complete");
    expect(store.getRecord("run-1")!.modelTrace).toEqual([]);
  });

  it("transcript는 복사된 상태 노출", () => {
    const store = new InMemoryRunStore({
      now() {
        return "2026-03-15T12:00:00.000Z";
      },
    });

    store.createRun({
      runId: "run-2",
      sessionId: "session-2",
      sessionKey: normalizeStoreSessionKey("project:main:copy"),
      message: "hi",
      acceptedAt: "2026-03-15T12:00:00.000Z",
      abortController: new AbortController(),
    });
    store.appendTranscript("project:main:copy", { role: "user", text: "hi", runId: "run-2" });

    const transcript = store.getSessionTranscript("project:main:copy");
    (transcript[0] as Record<string, unknown>)["text"] = "mutated";

    expect((store.getSessionTranscript("project:main:copy")[0] as Record<string, unknown>)["text"]).toBe("hi");
  });

  it("appendTranscript 는 주입한 시계로 찍은 at 을 돌려주고, 저장된 항목도 같은 at 이다(T-156)", () => {
    const store2 = new InMemoryRunStore({ now: () => "2000-01-01T00:00:00.007Z" });
    const at = store2.appendTranscript("project:main:s1", { role: "user", text: "hi", runId: "r1" });
    expect(at).toBe("2000-01-01T00:00:00.007Z");
    expect(store2.getSessionTranscript("project:main:s1").at(-1)?.at).toBe(at);
  });

  it("clearSessionTranscript가 세션의 모든 항목 제거", () => {
    const store2 = new InMemoryRunStore();
    store2.appendTranscript("project:main:s1", { role: "user", text: "hi", runId: "r1" });
    store2.appendTranscript("project:main:s1", { role: "assistant", text: "hello", runId: "r1" });
    store2.clearSessionTranscript("project:main:s1");
    expect(store2.getSessionTranscript("project:main:s1")).toEqual([]);
  });

  it("존재하지 않는 키에 clearSessionTranscript throw 안 함", () => {
    const store2 = new InMemoryRunStore();
    expect(() => store2.clearSessionTranscript("project:main:nonexistent")).not.toThrow();
  });

  it("clearSessionTranscript가 다른 세션에 영향 없음", () => {
    const store2 = new InMemoryRunStore();
    store2.appendTranscript("project:main:s1", { role: "user", text: "a", runId: "r1" });
    store2.appendTranscript("project:main:s2", { role: "user", text: "b", runId: "r2" });
    store2.clearSessionTranscript("project:main:s1");
    expect(store2.getSessionTranscript("project:main:s1")).toEqual([]);
    expect(store2.getSessionTranscript("project:main:s2")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 두 종류의 "timeout"이 이름으로 갈린다.
//
// `wait_timeout` — 기다리기를 그만뒀다. run은 살아 있을 수 있다.
// `aborted` + `abortReason:"timeout"` — run이 실제로 시간 초과로 중단됐다.
// 같은 이름을 쓰면 로그·프로토콜에서 둘이 뭉개진다.
// ---------------------------------------------------------------------------
describe("InMemoryRunStore — waitForRun 결말 세 가지", () => {
  function makeRunningRecord(store: InMemoryRunStore, runId = "run-w") {
    return store.createRun({
      runId,
      sessionId: "session-1",
      sessionKey: normalizeStoreSessionKey("project:main:main"),
      message: "hello",
      acceptedAt: "2026-03-15T12:00:00.000Z",
      abortController: new AbortController(),
    });
  }

  // TC-2-a
  it("run이 끝나기 전에 대기가 만료되면 wait_timeout이다 (timeout 아님)", async () => {
    const store = new InMemoryRunStore();
    makeRunningRecord(store);

    const result = (await store.waitForRun("run-w", { timeoutMs: 10 })) as Record<string, unknown>;

    expect(result["status"]).toBe("wait_timeout");
    expect(result["runId"]).toBe("run-w");
    // run은 여전히 살아 있다 — 대기를 그만뒀을 뿐이다.
    expect(store.getRecord("run-w")!.status).not.toBe("wait_timeout");
  });

  // TC-2-b
  it("없는 runId는 not_found", async () => {
    const store = new InMemoryRunStore();
    const result = (await store.waitForRun("nope", { timeoutMs: 10 })) as Record<string, unknown>;
    expect(result["status"]).toBe("not_found");
  });

  // TC-2-c
  it("이미 종결된 run은 즉시 스냅샷", async () => {
    // The clock sits right after completedAt below, inside the finished-record retention window.
    const store = new InMemoryRunStore({ now: () => "2026-03-15T12:00:02.000Z" });
    const record = makeRunningRecord(store, "run-done");
    record.status = "complete";
    record.completedAt = "2026-03-15T12:00:01.000Z";

    const result = (await store.waitForRun("run-done", { timeoutMs: 10 })) as Record<string, unknown>;
    expect(result["status"]).toBe("complete");
  });

  // TC-2-d — 이 작업의 핵심 대비.
  it("진짜 run 타임아웃은 aborted + abortReason:timeout이지 wait_timeout이 아니다", async () => {
    const store = new InMemoryRunStore();
    const record = makeRunningRecord(store, "run-to");

    const waited = store.waitForRun("run-to", { timeoutMs: 5_000 });
    record.status = "aborted";
    record.abortReason = "timeout";
    record.completedAt = "2026-03-15T12:00:01.000Z";
    store.resolveWaiters(record);

    const result = (await waited) as Record<string, unknown>;
    expect(result["status"]).toBe("aborted");
    expect(result["abortReason"]).toBe("timeout");
    expect(result["status"]).not.toBe("wait_timeout");
  });

  it("V-33 activeRunCount는 끝나지 않은 run만 센다", () => {
    const store = new InMemoryRunStore();
    const make = (runId: string) =>
      store.createRun({
        runId,
        sessionId: "s",
        sessionKey: normalizeStoreSessionKey("project:main:main"),
        message: "m",
        acceptedAt: "2026-03-15T12:00:00.000Z",
        abortController: new AbortController(),
      });
    expect(store.activeRunCount).toBe(0);
    const a = make("a");
    expect(store.activeRunCount).toBe(1);
    const b = make("b");
    const c = make("c");
    b.status = "streaming";
    expect(store.activeRunCount).toBe(3);
    a.status = "complete";
    expect(store.activeRunCount).toBe(2);
    b.status = "error";
    c.status = "aborted";
    expect(store.activeRunCount).toBe(0);
    // 이미 끝난 run에 종료가 한 번 더 와도 음수가 되지 않는다.
    a.status = "aborted";
    expect(store.activeRunCount).toBe(0);
  });

  it("I3 activeSessionKeys는 끝나지 않은 run의 세션 키를 나열하고, 끝난 run은 빠진다", () => {
    const store = new InMemoryRunStore();
    // 실행 기록은 정규 키만 담는다(T-211) — 픽스처도 정규 키다.
    const make = (runId: string, sessionKey: string) =>
      store.createRun({
        runId,
        sessionId: runId,
        sessionKey: normalizeStoreSessionKey(sessionKey),
        message: "m",
        acceptedAt: "2026-03-15T12:00:00.000Z",
        abortController: new AbortController(),
      });
    expect(store.activeSessionKeys()).toEqual([]);
    const a = make("a", "project:p:main");
    make("b", "project:p:side");
    const c = make("c", "project:q:main");
    make("d", "project:daily:cli:direct");
    expect([...store.activeSessionKeys()].sort()).toEqual([
      "project:daily:cli:direct",
      "project:p:main",
      "project:p:side",
      "project:q:main",
    ]);

    c.status = "complete";
    expect(store.activeSessionKeys()).not.toContain("project:q:main");
    a.status = "error";
    expect(store.activeSessionKeys()).not.toContain("project:p:main");
    expect(store.activeSessionKeys()).toHaveLength(2);
  });
});

describe("InMemoryRunStore — 끝난 기록은 끝난 뒤 10분까지 두고 거둔다 (T-519)", () => {
  const COMPLETED_AT = "2026-03-15T12:00:00.000Z";
  const completedMs = Date.parse(COMPLETED_AT);

  function makeStore() {
    let nowMs = completedMs;
    const store = new InMemoryRunStore({ now: () => new Date(nowMs).toISOString() });
    return {
      store,
      setAge(ms: number) {
        nowMs = completedMs + ms;
      },
    };
  }

  function addRun(store: InMemoryRunStore, runId: string, end?: { status: "complete" | "error" | "aborted"; completedAt: string | null }) {
    const record = store.createRun({
      runId,
      sessionId: "session-1",
      sessionKey: normalizeStoreSessionKey("project:main:main"),
      message: "hello",
      acceptedAt: "2026-03-15T11:59:00.000Z",
      abortController: new AbortController(),
    });
    if (end) {
      record.status = end.status;
      record.completedAt = end.completedAt;
    }
    return record;
  }

  it("끝난 지 정확히 10분째에는 아직 조회되고 대기도 끝난 결과를 돌려준다", async () => {
    const { store, setAge } = makeStore();
    addRun(store, "run-a", { status: "complete", completedAt: COMPLETED_AT });
    setAge(FINISHED_RUN_RETENTION_MS);

    expect(store.getRecord("run-a")?.runId).toBe("run-a");
    const waited = (await store.waitForRun("run-a", { timeoutMs: 10 })) as Record<string, unknown>;
    expect(waited["status"]).toBe("complete");
  });

  it("10분에서 1ms 라도 지나면 없는 runId 와 같다 — getRecord null · waitForRun not_found", async () => {
    const { store, setAge } = makeStore();
    addRun(store, "run-a", { status: "error", completedAt: COMPLETED_AT });
    setAge(FINISHED_RUN_RETENTION_MS + 1);

    expect(store.getRecord("run-a")).toBeNull();
    expect(await store.waitForRun("run-a", { timeoutMs: 10 })).toEqual({ runId: "run-a", status: "not_found" });
  });

  it("거둔 기록과 한 번도 없던 runId 는 waitForRun 결과가 같다", async () => {
    const { store, setAge } = makeStore();
    addRun(store, "run-gone", { status: "aborted", completedAt: COMPLETED_AT });
    setAge(FINISHED_RUN_RETENTION_MS + 1);

    const gone = await store.waitForRun("run-gone", { timeoutMs: 10 });
    const never = await store.waitForRun("run-never", { timeoutMs: 10 });
    expect({ ...gone, runId: "x" }).toEqual({ ...never, runId: "x" });
  });

  it("끝나지 않은 기록은 아무리 오래돼도 남는다 — 조회도, 새 run 을 만든 뒤에도", () => {
    const { store, setAge } = makeStore();
    const running = addRun(store, "run-live");
    running.status = "streaming";
    setAge(FINISHED_RUN_RETENTION_MS * 100);

    expect(store.getRecord("run-live")?.status).toBe("streaming");
    addRun(store, "run-new");
    expect(store.getRecord("run-live")?.status).toBe("streaming");
    expect(store.activeRunCount).toBe(2);
  });

  it("끝났는데 completedAt 이 없거나 읽을 수 없으면 거두지 않는다", () => {
    const { store, setAge } = makeStore();
    addRun(store, "run-null", { status: "complete", completedAt: null });
    addRun(store, "run-bad", { status: "complete", completedAt: "not-a-date" });
    setAge(FINISHED_RUN_RETENTION_MS * 100);

    expect(store.getRecord("run-null")?.runId).toBe("run-null");
    expect(store.getRecord("run-bad")?.runId).toBe("run-bad");
    addRun(store, "run-new");
    expect(store.getRecord("run-null")?.runId).toBe("run-null");
    expect(store.getRecord("run-bad")?.runId).toBe("run-bad");
  });

  it("getRecord 는 만료된 기록을 없는 것으로 읽을 뿐 지우지 않는다", () => {
    const { store, setAge } = makeStore();
    addRun(store, "run-a", { status: "complete", completedAt: COMPLETED_AT });
    setAge(FINISHED_RUN_RETENTION_MS + 1);
    expect(store.getRecord("run-a")).toBeNull();
    expect(store.getRecord("run-a")).toBeNull();

    // Moving the clock back inside the window shows the record is still in the map.
    setAge(FINISHED_RUN_RETENTION_MS);
    expect(store.getRecord("run-a")?.runId).toBe("run-a");
  });

  it("createRun 이 만료된 끝난 기록을 맵에서 지운다 — 시계를 되돌려도 돌아오지 않는다", () => {
    const { store, setAge } = makeStore();
    for (const id of ["run-1", "run-2", "run-3"]) {
      addRun(store, id, { status: "complete", completedAt: COMPLETED_AT });
    }
    setAge(FINISHED_RUN_RETENTION_MS + 1);
    addRun(store, "run-new");

    setAge(0);
    for (const id of ["run-1", "run-2", "run-3"]) {
      expect(store.getRecord(id)).toBeNull();
    }
    expect(store.getRecord("run-new")?.runId).toBe("run-new");
  });

  it("createRun 은 만료분만 거두고 보관 시간 안의 끝난 기록과 진행 중 기록은 남긴다", () => {
    const { store, setAge } = makeStore();
    const laterCompletedAt = new Date(completedMs + 1).toISOString();
    addRun(store, "run-expired", { status: "complete", completedAt: COMPLETED_AT });
    addRun(store, "run-edge", { status: "complete", completedAt: laterCompletedAt });
    const live = addRun(store, "run-live");
    live.status = "streaming";

    // run-expired is 1ms past the window; run-edge is exactly at it.
    setAge(FINISHED_RUN_RETENTION_MS + 1);
    addRun(store, "run-new");

    setAge(0);
    expect(store.getRecord("run-expired")).toBeNull();
    expect(store.getRecord("run-edge")?.runId).toBe("run-edge");
    expect(store.getRecord("run-live")?.status).toBe("streaming");
  });

  // The window is a promise to RPC clients: both language guides state it in both sections.
  it.each([
    ["ko", "10분"],
    ["en", "10 minutes"],
  ])("RPC 문서(%s)의 agent.wait·agent.abort 절이 보관 시간을 적는다", (lang, phrase) => {
    expect(FINISHED_RUN_RETENTION_MS).toBe(10 * 60_000);
    const doc = fs.readFileSync(fileURLToPath(new URL(`../../../docs/${lang}/gateway-rpc.md`, import.meta.url)), "utf-8");
    for (const method of ["agent.wait", "agent.abort"]) {
      const start = doc.indexOf(`### \`${method}\``);
      expect(start).toBeGreaterThanOrEqual(0);
      const end = doc.indexOf("\n### ", start + 1);
      const section = doc.slice(start, end === -1 ? undefined : end);
      expect(section).toContain(phrase);
    }
  });
});

describe("InMemoryRunStore.getRunChannel — 따라잡기가 run 의 채널을 읽는 곳 (T-1004)", () => {
  const base = {
    sessionId: "session-1",
    sessionKey: normalizeStoreSessionKey("project:main:main"),
    message: "hello",
    acceptedAt: "2026-03-15T12:00:00.000Z",
  };

  it("R1 채널을 달고 만든 run 이면 그 채널을 돌려준다", () => {
    const store = new InMemoryRunStore();
    store.createRun({ ...base, runId: "tg", channel: "telegram", abortController: new AbortController() });
    expect(store.getRunChannel("tg")).toBe("telegram");
  });

  it("R2 모르는 run · 채널 없이 만든 run 이면 undefined", () => {
    const store = new InMemoryRunStore();
    store.createRun({ ...base, runId: "plain", abortController: new AbortController() });
    expect(store.getRunChannel("nope")).toBeUndefined();
    expect(store.getRunChannel("plain")).toBeUndefined();
  });
});

describe("InMemoryRunStore.activeRunIds — 종료가 거둘 run (T-1230)", () => {
  const base = {
    sessionId: "session-1",
    sessionKey: normalizeStoreSessionKey("project:main:main"),
    message: "hello",
    acceptedAt: "2026-03-15T12:00:00.000Z",
  };
  function add(store: InMemoryRunStore, runId: string, status?: "streaming" | "complete" | "aborted" | "error") {
    const record = store.createRun({ ...base, runId, abortController: new AbortController() });
    if (status) record.status = status;
    if (status && status !== "streaming") record.completedAt = base.acceptedAt;
    return record;
  }

  it("AR-1 accepted·진행 중만 — 끝난(complete·aborted) run 은 없다", () => {
    const store = new InMemoryRunStore({ now: () => base.acceptedAt });
    add(store, "accepted");
    add(store, "streaming", "streaming");
    add(store, "done", "complete");
    add(store, "stopped", "aborted");
    expect(store.activeRunIds().sort()).toEqual(["accepted", "streaming"]);
  });

  it("AR-2 보존 기간(10분) 안에 남은 끝난 기록도 들지 않는다", () => {
    const store = new InMemoryRunStore({ now: () => base.acceptedAt });
    add(store, "failed", "error");
    expect(store.getRecord("failed")).not.toBeNull();
    expect(store.activeRunIds()).toEqual([]);
  });

  it("AR-3 빈 저장소는 []", () => {
    expect(new InMemoryRunStore().activeRunIds()).toEqual([]);
  });

  it("AR-4 돌려받은 배열을 바꿔도 저장소는 그대로다", () => {
    const store = new InMemoryRunStore();
    add(store, "a");
    store.activeRunIds().length = 0;
    expect(store.activeRunIds()).toEqual(["a"]);
  });
});

describe("InMemoryRunStore — 스냅샷은 종료 상태 갈래마다 만들어진다 (T-032)", () => {
  function makeRecord(store: InMemoryRunStore, runId: string) {
    return store.createRun({
      runId,
      sessionId: "session-1",
      sessionKey: normalizeStoreSessionKey("project:main:main"),
      message: "hello",
      acceptedAt: "2026-03-15T12:00:00.000Z",
      abortController: new AbortController(),
    });
  }

  it("W1 complete 로 끝나면 status complete · aborted false · result 그대로", async () => {
    const store = new InMemoryRunStore({ now: () => "2026-03-15T12:00:02.000Z" });
    const record = makeRecord(store, "run-c");
    const waiting = store.waitForRun("run-c", { timeoutMs: 1_000 });
    record.status = "complete";
    record.result = { text: "done", attempt: 1, model: "m" };
    record.completedAt = "2026-03-15T12:00:01.000Z";
    store.resolveWaiters(record);

    expect(await waiting).toMatchObject({
      runId: "run-c",
      status: "complete",
      aborted: false,
      result: { text: "done", attempt: 1, model: "m" },
      completedAt: "2026-03-15T12:00:01.000Z",
    });
  });

  it("W2 error 로 끝나면 status error · aborted false · error 그대로", async () => {
    const store = new InMemoryRunStore({ now: () => "2026-03-15T12:00:02.000Z" });
    const record = makeRecord(store, "run-e");
    const waiting = store.waitForRun("run-e", { timeoutMs: 1_000 });
    record.status = "error";
    record.error = "boom";
    record.completedAt = "2026-03-15T12:00:01.000Z";
    store.resolveWaiters(record);

    expect(await waiting).toMatchObject({ runId: "run-e", status: "error", aborted: false, error: "boom" });
  });

  it("W3 aborted 로 끝나면 대기자 모두가 같은 값을 등록 순서대로 받는다", async () => {
    const store = new InMemoryRunStore({ now: () => "2026-03-15T12:00:02.000Z" });
    const record = makeRecord(store, "run-a");
    const order: string[] = [];
    const first = store.waitForRun("run-a", { timeoutMs: 1_000 }).then((value) => {
      order.push("first");
      return value;
    });
    const second = store.waitForRun("run-a", { timeoutMs: 1_000 }).then((value) => {
      order.push("second");
      return value;
    });
    record.status = "aborted";
    record.abortReason = "user";
    record.error = "run aborted";
    record.completedAt = "2026-03-15T12:00:01.000Z";
    store.resolveWaiters(record);

    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ runId: "run-a", status: "aborted", aborted: true, abortReason: "user" });
    expect(order).toEqual(["first", "second"]);
  });

  it("W4 끝나지 않은 run 으로 resolveWaiters 를 부르면 runId·status 를 담아 던지고 대기자는 풀리지 않는다", async () => {
    const store = new InMemoryRunStore();
    const record = makeRecord(store, "run-live");
    let settled = false;
    const waiting = store.waitForRun("run-live", { timeoutMs: 30 }).then((value) => {
      settled = true;
      return value;
    });

    expect(() => store.resolveWaiters(record)).toThrow(/run-live.*accepted/);
    record.status = "streaming";
    expect(() => store.resolveWaiters(record)).toThrow(/run-live.*streaming/);
    await Promise.resolve();
    expect(settled).toBe(false);
    // The waiter is still registered and ends only by its own wait expiry.
    expect(await waiting).toEqual({ runId: "run-live", status: "wait_timeout" });
  });
});
