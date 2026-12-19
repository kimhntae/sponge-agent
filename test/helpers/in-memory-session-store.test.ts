import { describe, expect, it } from "vitest";
import { InMemorySessionStore } from "./in-memory-session-store.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";

// T-552 — the helper implements the whole `SessionStore` contract now that every method is required.
describe("인메모리 session store — 필수가 된 메서드", () => {
  it("C1 listSessions 는 기록한 세션을 모두 돌려주고 projectId 로 거른다", () => {
    const store = new InMemorySessionStore();
    store.getOrCreateSession("project:a:main");
    store.getOrCreateSession("project:b:main");
    expect(store.listSessions().map((s) => s.key).sort()).toEqual(["project:a:main", "project:b:main"]);
    expect(store.listSessions({ projectId: "a" }).map((s) => s.key)).toEqual(["project:a:main"]);
  });

  it("C2 deleteSession 뒤 그 세션만 사라진다", async () => {
    const store = new InMemorySessionStore();
    store.getOrCreateSession("project:a:main");
    store.getOrCreateSession("project:b:main");
    await store.deleteSession("project:a:main");
    expect(store.getSession("project:a:main")).toBeNull();
    expect(store.listSessions().map((s) => s.key)).toEqual(["project:b:main"]);
  });

  it("C3 compactSession — 압축기가 없으면 거절하고, 있으면 정규 키로 위임한다", async () => {
    expect(await new InMemorySessionStore().compactSession("project:a:main")).toEqual({
      ok: false,
      reason: "Compaction is not configured",
    });
    const keys: string[] = [];
    const store = new InMemorySessionStore(() => ({
      compactSession: async (key) => {
        keys.push(key);
        return { ok: true, compacted: true, summary: "요약" };
      },
    }));
    expect(await store.compactSession("project:a:main")).toEqual({ ok: true, compacted: true, summary: "요약" });
    expect(keys).toEqual([normalizeStoreSessionKey("project:a:main")]);
  });
});

describe("인메모리 session store", () => {
  it("markRunFinished가 실패한 run·usage 카운터 추적", () => {
    const store = new InMemorySessionStore();

    store.markRunAccepted({
      sessionKey: "project:main:errors",
      sessionId: store.getOrCreateSession("project:main:errors").sessionId,
      runId: "run-1",
      acceptedAt: "2026-03-15T12:00:00.000Z",
    });
    const session = store.markRunFinished({
      sessionKey: "project:main:errors",
      sessionId: store.getOrCreateSession("project:main:errors").sessionId,
      runId: "run-1",
      completedAt: "2026-03-15T12:00:01.000Z",
      status: "error",
      toolCalls: 2,
      assistantMessages: 1,
    });

    expect(session.lastRunId).toBe("run-1");
    expect(session.usage).toMatchObject({
      totalRuns: 1,
      completedRuns: 0,
      failedRuns: 1,
      toolCalls: 2,
      assistantMessages: 1,
    });
  });

  it("반환된 스냅샷은 변경 가능한 내부 상태를 노출하지 않음", () => {
    const store = new InMemorySessionStore();
    const created = store.getOrCreateSession("project:main:copy");

    (created as Record<string, unknown>)["usage"] = {
      ...((created as Record<string, unknown>)["usage"] as Record<string, unknown>),
    };
    (created.usage as Record<string, unknown>)["totalRuns"] = 999;

    const fresh = store.getSession("project:main:copy");

    expect(fresh!.usage.totalRuns).toBe(0);
    expect(fresh!.usage).not.toBe(created.usage);
  });

  it("진단이 복사된 세션 스냅샷 반환", () => {
    const store = new InMemorySessionStore();
    store.markRunAccepted({
      sessionKey: "project:main:diag",
      sessionId: store.getOrCreateSession("project:main:diag").sessionId,
      runId: "run-1",
      acceptedAt: "2026-03-15T12:00:00.000Z",
    });

    const diagnostics = store.getDiagnostics();
    diagnostics.sessions[0]!.usage.totalRuns = 999;

    expect(store.getDiagnostics()).toEqual({
      sessionCount: 1,
      sessions: [
        expect.objectContaining({
          key: "project:main:diag",
          usage: expect.objectContaining({
            totalRuns: 1,
          }),
        }),
      ],
    });
  });
});
