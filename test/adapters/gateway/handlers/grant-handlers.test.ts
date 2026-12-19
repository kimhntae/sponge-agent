/**
 * `grants.*` RPC · 세션 종료 시 세션 grant 소멸 — project-fs-boundary Phase B §5 (c)·(j) T-B26·T-B90~T-B93 (D-B10).
 */
import { describe, it, expect, vi } from "vitest";
import { buildGrantHandlers } from "../../../../src/adapters/gateway/handlers/grant-handlers.js";
import { buildSessionMgmtHandlers } from "../../../../src/adapters/gateway/handlers/session-mgmt-handlers.js";
import { formatGrantList, type GrantAdmin, type ListedGrant } from "../../../../src/contracts/security/path-grants.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import { noopRemoval } from "../../../helpers/project-removal.js";

const grantHandlers = (grants: GrantAdmin) => buildGrantHandlers({ ownerCommands: new OwnerCommandService({ locale: "ko", grants, removeProject: noopRemoval }) });

function admin(rows: ListedGrant[]): GrantAdmin & { revoked: number[]; cleared: string[] } {
  const revoked: number[] = [];
  const cleared: string[] = [];
  return {
    revoked,
    cleared,
    list: () => rows,
    revoke: (_key, n) => {
      const row = rows.find((r) => r.n === n);
      if (!row) return { ok: false, reason: "not_found" };
      revoked.push(n);
      return { ok: true, revoked: row };
    },
    clearSession: (key) => cleared.push(key),
  };
}

const rows: ListedGrant[] = [
  { n: 1, path: "/o", mode: "write", scope: "persistent", applied: true },
  { n: 2, path: "/o2", mode: "read", scope: "session", applied: true },
];

describe("grant RPC", () => {
  it("T-B90 grants.list는 저장소 순서 그대로", async () => {
    const handlers = grantHandlers(admin(rows));
    expect(await handlers["grants.list"]!({ sessionKey: "project:daily:cli" }, {} as never)).toEqual({ grants: rows, text: expect.any(String) });
  });

  it("T-B91·T-B92 grants.revoke는 해제한 항목을 돌려준다", async () => {
    const a = admin(rows);
    const handlers = grantHandlers(a);
    expect(await handlers["grants.revoke"]!({ sessionKey: "k", n: 2 }, {} as never)).toEqual({ revoked: rows[1], text: expect.any(String) });
    expect(a.revoked).toEqual([2]);
  });

  it("T-B93 범위 밖·비정수·sessionKey 없음은 오류 — 저장소 불변", async () => {
    const a = admin(rows);
    const handlers = grantHandlers(a);
    for (const params of [{ sessionKey: "k", n: 0 }, { sessionKey: "k", n: 99 }, { sessionKey: "k", n: 1.5 }, { n: 1 }]) {
      await expect(handlers["grants.revoke"]!(params, {} as never)).rejects.toThrow();
    }
    expect(a.revoked).toEqual([]);
  });

  it("T-B26 sessions.reset·delete는 세션 grant를 지운다", async () => {
    const a = admin(rows);
    const handlers = buildSessionMgmtHandlers({
      sessionStore: { resetSession: vi.fn(async () => {}), deleteSession: vi.fn(async () => {}) } as never,
      agentService: { clearSessionTranscript: () => {}, getChatHistory: () => ({ messages: [] }) } as never,
      onSessionEnded: (key) => a.clearSession(key),
    });
    await handlers["sessions.reset"]!({ sessionKey: "project:daily:cli" }, {} as never);
    await handlers["sessions.delete"]!({ sessionKey: "project:daily:tg:1" }, {} as never);
    expect(a.cleared).toEqual(["project:daily:cli", "project:daily:tg:1"]);
  });
});

describe("grant RPC — 응답 text 는 서비스 문구 (명령 통합 D5)", () => {
  it("목록·철회의 text 는 비지 않았고 서비스가 같은 결과에 내는 문장과 같다", async () => {
    const service = new OwnerCommandService({ locale: "ko", grants: admin(rows), removeProject: noopRemoval });
    const handlers = buildGrantHandlers({ ownerCommands: service });
    const listed = (await handlers["grants.list"]!({ sessionKey: "k" }, {} as never)) as Record<string, unknown>;
    expect(listed["text"]).toBe(formatGrantList(rows, "ko"));
    const revoked = (await handlers["grants.revoke"]!({ sessionKey: "k", n: 1 }, {} as never)) as Record<string, unknown>;
    expect(revoked["text"]).toBe(ownerCommandText("ko").grants.revoked("persistent", "/o"));
  });
});
