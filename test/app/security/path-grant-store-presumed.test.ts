/**
 * 추정 쓰기의 승인 선택지·기록 (T-1233, 명세 PM-08·PM-07·PM-09). run 20261112_t1233-bash-guess-write §5 S1~S11.
 */
import { describe, expect, it, vi } from "vitest";
import { PathGrantStore, createSessionApproval, type GrantManifestSource } from "../../../src/app/security/path-grant-store.js";
import { createApprovalRouter } from "../../../src/app/security/approval-router.js";
import type { ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type {
  ApprovalAccess,
  ApprovalAnswer,
  ApprovalPort,
  ApprovalRequest,
  PathApprovalRequest,
} from "../../../src/contracts/security/approval.js";

const pathOnly = (r: ApprovalRequest): PathApprovalRequest | undefined => (r.kind === "path" || r.kind === "bash" ? r : undefined);
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

const KEY = normalizeStoreSessionKey("project:daily:cli");
const OTHER = normalizeStoreSessionKey("project:daily:cli:other");

function manifests() {
  const files = new Map<string, ProjectManifest>([
    [
      "daily",
      {
        name: "daily",
        createdAt: "2026-01-01",
        templateVersion: 1,
        agent: {},
      },
    ],
  ]);
  const source: GrantManifestSource = {
    loadManifest: (name) => {
      const m = files.get(name);
      return m ? { ok: true, value: m } : { ok: false, reason: "missing" };
    },
    updateManifest: (name, mutate) => {
      const current = files.get(name);
      if (!current) return { ok: false, reason: "missing" };
      const next = mutate(current);
      files.set(name, next);
      return { ok: true, manifest: next };
    },
  };
  return { files, source };
}

function setup(
  answer: ApprovalAnswer,
  over: {
    trust?: "live-owner" | "deferred-owner";
    folder?: boolean;
    singlePathGrantable?: (kind: "path" | "bash", access: ApprovalAccess) => boolean;
    m?: ReturnType<typeof manifests>;
  } = {},
) {
  const m = over.m ?? manifests();
  const store = new PathGrantStore({ notApplied: () => [], manifests: m.source });
  const seen: ApprovalRequest[] = [];
  const port: ApprovalPort = {
    request: vi.fn(async (req: ApprovalRequest) => {
      seen.push(req);
      return answer;
    }),
  };
  const trust = over.trust ?? "live-owner";
  const approve = createSessionApproval({
    port,
    store,
    sessionKey: KEY,
    channelType: () => "cli",
    runId: () => "run-1",
    trust: () => ({ reach: "owner-only", trust }),
    ...(over.folder === false ? {} : { folderFor: () => ({ folder: "/o", mode: "write" as const }) }),
    ...(over.singlePathGrantable ? { singlePathGrantable: over.singlePathGrantable } : {}),
  });
  return { m, store, seen, port, approve };
}

const presumed = { path: "/o/x.json", mode: "write" as const, basis: "presumed" as const };
const bash = (accesses: ApprovalAccess[]) => ({ kind: "bash" as const, toolName: "bash", accesses, command: "x" });

describe("createSessionApproval — 추정 쓰기 (PM-08)", () => {
  it("PM-08 S1 소유자 대화의 추정 쓰기는 한 번·읽기만(세션)·읽기만(영구)만 낸다 — 쓰기 세션·영구·폴더 없음", async () => {
    const { approve, seen } = setup("deny");
    await approve(bash([presumed]));
    expect(new Set(seen[0]!.scopes)).toEqual(new Set(["once", "session-read", "persistent-read"]));
    expect(seen[0]!.scopes).toHaveLength(3);
    expect(pathOnly(seen[0]!)?.folder).toBeUndefined();
  });

  it("PM-08 S2 영구를 줄 수 없는 세션은 한 번·읽기만(세션)만", async () => {
    const { approve, seen } = setup("deny", { trust: "deferred-owner" });
    await approve(bash([presumed]));
    expect(new Set(seen[0]!.scopes)).toEqual(new Set(["once", "session-read"]));
    expect(seen[0]!.scopes).toHaveLength(2);
  });

  it("PM-07 S3 확실한 쓰기가 섞이면 한 번만 — 읽기 승인으로는 그 쓰기가 수행되지 않는다", async () => {
    for (const clear of [{ path: "/o/b", mode: "write" as const }, { path: "/o/b", mode: "write" as const, basis: "clear" as const }]) {
      const { approve, seen } = setup("deny");
      await approve(bash([presumed, clear]));
      expect(seen[0]!.scopes).toEqual(["once"]);
    }
  });

  it("PM-08 S4 확실한 쓰기만이면 선택지가 그대로다(세 범위 + 폴더)", async () => {
    const { approve, seen } = setup("deny");
    await approve(bash([{ path: "/o/x", mode: "write" }]));
    expect(seen[0]!.scopes).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder"]);
    expect(pathOnly(seen[0]!)?.folder).toBe("/o");
  });

  it("PM-07 S5 삭제·이동 피연산자가 섞이면 한 번만", async () => {
    const { approve, seen } = setup("deny");
    await approve(bash([presumed, { path: "/o/old", mode: "write", basis: "clear" }]));
    expect(seen[0]!.scopes).toEqual(["once"]);
    const del = setup("deny");
    await del.approve(bash([presumed, { path: "/o/old", mode: "delete" }]));
    expect(del.seen[0]!.scopes).toEqual(["once"]);
  });

  it("S6 추정 쓰기 + 읽기 접근이면 읽기 선택지를 낸다", async () => {
    const { approve, seen } = setup("deny");
    await approve(bash([presumed, { path: "/o/r", mode: "read" }]));
    expect(new Set(seen[0]!.scopes)).toEqual(new Set(["once", "session-read", "persistent-read"]));
  });

  it("PM-09 S7 읽기만(세션) 답은 모든 접근을 읽기로 기록하고 readOnly 를 돌려준다 — 다른 세션엔 없다", async () => {
    const { approve, store } = setup("session-read");
    expect(await approve(bash([presumed]))).toEqual({ granted: true, scope: "session", readOnly: true });
    expect(store.sessionGrants(KEY)).toEqual([{ path: "/o/x.json", mode: "read" }]);
    expect(store.sessionGrants(OTHER)).toEqual([]);
  });

  it("PM-08 S8 읽기만(영구)은 재시작 뒤에도 읽기로만 남는다 — 저장 모양은 기존 grants", async () => {
    const m = manifests();
    const { approve } = setup("persistent-read", { m });
    expect(await approve(bash([presumed]))).toEqual({ granted: true, scope: "persistent", readOnly: true });
    const restarted = new PathGrantStore({ notApplied: () => [], manifests: m.source });
    const rows = restarted.list(KEY);
    expect(rows.map((r) => [r.path, r.mode, r.scope])).toEqual([["/o/x.json", "read", "persistent"]]);
    const saved = m.files.get("daily")!.grants!;
    expect(saved).toHaveLength(1);
    expect(Object.keys(saved[0]!).sort()).toEqual(["grantedAt", "mode", "path", "via"]);
    expect(saved[0]!.mode).toBe("read");
  });

  it("PM-08 S9 한 번 답은 기록하지 않고 readOnly 도 없다 — 같은 접근은 다시 묻는다", async () => {
    const { approve, store, port, m } = setup("once");
    expect(await approve(bash([presumed]))).toEqual({ granted: true, scope: "once" });
    expect(store.sessionGrants(KEY)).toEqual([]);
    expect(m.files.get("daily")!.grants).toBeUndefined();
    await approve(bash([presumed]));
    expect(port.request).toHaveBeenCalledTimes(2);
  });

  it("PM-08 S10 추정 요청에 제시하지 않은 쓰기 답이 오면 라우터가 거부한다 — 기록 0", async () => {
    for (const answer of ["session", "persistent", "session-folder", "persistent-folder"] as const) {
      const router = createApprovalRouter({ surfaces: [() => Promise.resolve(answer)] });
      const m = manifests();
      const store = new PathGrantStore({ notApplied: () => [], manifests: m.source });
      const approve = createSessionApproval({
        port: router,
        store,
        sessionKey: KEY,
        channelType: () => "cli",
        runId: () => undefined,
        trust: () => ({ reach: "owner-only", trust: "live-owner" }),
        folderFor: () => ({ folder: "/o", mode: "write" }),
      });
      expect(await approve(bash([presumed])), answer).toEqual({ granted: false, reason: "denied" });
      expect(store.sessionGrants(KEY)).toEqual([]);
      expect(m.files.get("daily")!.grants).toBeUndefined();
    }
  });

  it("S11 읽기 선택지의 단일 경로 가능 여부는 읽기 모드로 묻는다", async () => {
    // 쓰기로는 이룰 수 없고(예: Linux 의 없는 밖 파일) 읽기로는 가능한 경로.
    const grantable = (_kind: "path" | "bash", access: ApprovalAccess) => access.mode === "read";
    const { approve, seen } = setup("deny", { singlePathGrantable: grantable });
    await approve(bash([presumed]));
    expect(new Set(seen[0]!.scopes)).toEqual(new Set(["session-read", "persistent-read"]));
  });
});
