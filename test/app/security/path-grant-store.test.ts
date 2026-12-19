/**
 * grant 저장소 + 세션 승인 함수 — project-fs-boundary Phase B §5 (c)·(e)·(j).
 * T-B24~T-B29 · T-B32 · T-B50 · T-B54~T-B56 · T-B90~T-B93 (D-B5·D-B10, 명세 PM-08·PM-09·PM-13).
 */
import { describe, it, expect, expectTypeOf, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PathGrantStore, createSessionApproval, type GrantManifestSource } from "../../../src/app/security/path-grant-store.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import type { ManifestParseResult, ProjectManifest } from "../../../src/contracts/projects/manifest.js";
import { validateProjectManifest } from "../../../src/contracts/projects/manifest.js";
import type { ApprovalAnswer, ApprovalPort, ApprovalRequest, ApprovalResult, PathApprovalRequest } from "../../../src/contracts/security/approval.js";

const pathOnly = (r: ApprovalRequest): PathApprovalRequest | undefined => (r.kind === "path" || r.kind === "bash" ? r : undefined);
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { makeTempDir, cleanupDir } from "../../helpers/temp-dir.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { decidePathTier } from "../../../src/core/security/path-tier.js";
import { singlePathGrantableOn } from "../../../src/core/security/approval-folder.js";
import { toAbsolute } from "../../../src/adapters/tools/fs/shared.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../helpers/shared-zone-fixture.js";

let tmp: string;
let O: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-grants-"));
  O = path.join(tmp, "outside");
  fs.mkdirSync(O, { recursive: true });
});
afterEach(() => cleanupDir(tmp));

function manifest(name: string, grants?: ProjectManifest["grants"]): ProjectManifest {
  return {
    name,
    createdAt: "2026-01-01",
    templateVersion: 1,
    agent: {},
    ...(grants ? { grants } : {}),
  };
}

function makeManifests() {
  const files = new Map<string, ProjectManifest>([
    ["daily", manifest("daily")],
    ["news", manifest("news")],
  ]);
  const saves: string[] = [];
  return {
    files,
    saves,
    source: {
      loadManifest: (name: string): ManifestParseResult => {
        const m = files.get(name);
        return m ? { ok: true, value: m } : { ok: false, reason: "missing" };
      },
      updateManifest: (name: string, mutate: (m: ProjectManifest) => ProjectManifest) => {
        const current = files.get(name);
        if (!current) return { ok: false as const, reason: "missing" };
        const m = mutate(current);
        if (m === current) return { ok: true as const, manifest: current };
        // 영속 포맷 검증 — 저장되는 모양이 스키마를 통과해야 한다(T-B34).
        expect(validateProjectManifest(JSON.parse(JSON.stringify(m))).ok).toBe(true);
        saves.push(name);
        files.set(name, m);
        return { ok: true as const, manifest: m };
      },
    },
  };
}

const DAILY = "project:daily:cli";

describe("PathGrantStore — 범위별 저장", () => {
  it("T-B25 세션 grant는 그 세션에만 있다", () => {
    const { source } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "read" }], "session", "cli");
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: O, mode: "read" }]);
    expect(store.sessionGrants(normalizeStoreSessionKey("project:daily:cli:other"))).toEqual([]);
  });

  it("T-B26 clearSession이 세션 grant를 지운다", () => {
    const { source } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "read" }], "session", "cli");
    store.clearSession(normalizeStoreSessionKey(DAILY));
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([]);
  });

  it("T-B27 새 저장소(재시작)는 세션 grant가 없고 영구 grant는 매니페스트에 남는다", () => {
    const { source } = makeManifests();
    new PathGrantStore({ notApplied: () => [], manifests: source }).add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "write" }], "persistent", "cli");
    const restarted = new PathGrantStore({ notApplied: () => [], manifests: source });
    expect(restarted.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([]);
    expect(restarted.list(normalizeStoreSessionKey(DAILY))).toEqual([{ n: 1, path: O, mode: "write", scope: "persistent", applied: true }]);
  });

  it("T-B28 영구 grant는 project.json에 path·mode·grantedAt·via로 기록된다", () => {
    const { source, files, saves } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source, now: () => new Date("2026-09-24T01:02:03Z") });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "write" }], "persistent", "telegram");
    expect(saves).toEqual(["daily"]);
    expect(files.get("daily")!.grants).toEqual([
      { path: O, mode: "write", grantedAt: "2026-09-24T01:02:03.000Z", via: "telegram" },
    ]);
    // 프로젝트 분리 — news 매니페스트는 그대로(BA-5).
    expect(files.get("news")!.grants).toBeUndefined();
  });

  it("T-B29 같은 path+mode는 한 번만, 쓰기가 있으면 같은 경로 읽기는 기록하지 않는다", () => {
    const { source, files } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "read" }], "persistent", "cli");
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "read" }], "persistent", "cli");
    expect(files.get("daily")!.grants).toHaveLength(1);
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "write" }], "persistent", "cli");
    expect(files.get("daily")!.grants).toHaveLength(2);
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "read" }], "persistent", "cli");
    expect(files.get("daily")!.grants).toHaveLength(2);
  });

  it("T-B32 기록 경로는 realpath로 정규화된다 (OQ-2)", () => {
    const link = path.join(tmp, "link");
    fs.symlinkSync(O, link);
    const { source } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: link, mode: "read" }], "session", "cli");
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: O, mode: "read" }]);
  });
});

describe("PathGrantStore — 목록·해제 (T-B90~T-B93)", () => {
  function seeded() {
    const m = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: m.source });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: `${O}/a`, mode: "read" }, { path: `${O}/b`, mode: "write" }], "persistent", "cli");
    store.add(normalizeStoreSessionKey(DAILY), [{ path: `${O}/c`, mode: "read" }], "session", "cli");
    return { ...m, store };
  }

  it("T-B90 영구 먼저, 세션 다음, 1부터 연속 번호", () => {
    const { store } = seeded();
    expect(store.list(normalizeStoreSessionKey(DAILY)).map((g) => [g.n, g.scope, g.path])).toEqual([
      [1, "persistent", `${O}/a`],
      [2, "persistent", `${O}/b`],
      [3, "session", `${O}/c`],
    ]);
  });

  it("T-B91 영구 해제는 project.json에서 지운다", () => {
    const { store, files } = seeded();
    const result = store.revoke(normalizeStoreSessionKey(DAILY), 1);
    expect(result).toMatchObject({ ok: true, revoked: { path: `${O}/a`, scope: "persistent" } });
    expect(files.get("daily")!.grants!.map((g) => g.path)).toEqual([`${O}/b`]);
  });

  it("T-B92 세션 해제는 세션 저장소에서 지운다", () => {
    const { store } = seeded();
    expect(store.revoke(normalizeStoreSessionKey(DAILY), 3).ok).toBe(true);
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([]);
  });

  it("T-B93 범위 밖 번호는 not_found — 저장소 불변", () => {
    const { store, files } = seeded();
    const before = JSON.stringify(files.get("daily"));
    expect(store.revoke(normalizeStoreSessionKey(DAILY), 0)).toEqual({ ok: false, reason: "not_found" });
    expect(store.revoke(normalizeStoreSessionKey(DAILY), 99)).toEqual({ ok: false, reason: "not_found" });
    expect(JSON.stringify(files.get("daily"))).toBe(before);
  });

  it("해제 로그에 경로가 없다", () => {
    const m = makeManifests();
    const logger = new InMemoryStructuredLogger();
    const store = new PathGrantStore({ notApplied: () => [], manifests: m.source, logger });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: O, mode: "read" }], "session", "cli");
    store.revoke(normalizeStoreSessionKey(DAILY), 1);
    const events = logger.snapshot().filter((e) => e.event === "path_boundary.revoked");
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(tmp);
  });
});

/** 해석기가 뺀 승인을 목록에 "적용 안 됨"으로 (T-1246 design §5 S1~S4). */
describe("PathGrantStore — 적용 안 됨 표시 (T-1246)", () => {
  const KEY = normalizeStoreSessionKey(DAILY);

  it("S1 영구·세션에 같은 path+mode 가 있으면 둘 다 표시하고, 나머지는 적용 중이다", () => {
    const m = makeManifests();
    const store = new PathGrantStore({
      manifests: m.source,
      notApplied: () => [{ path: `${O}/w`, mode: "write", reason: "sealed" }],
    });
    store.add(KEY, [{ path: `${O}/w`, mode: "write" }, { path: `${O}/r`, mode: "read" }], "persistent", "cli");
    store.add(KEY, [{ path: `${O}/w`, mode: "write" }], "session", "cli");
    expect(store.list(KEY)).toEqual([
      { n: 1, path: `${O}/w`, mode: "write", scope: "persistent", applied: false, reason: "sealed" },
      { n: 2, path: `${O}/r`, mode: "read", scope: "persistent", applied: true },
      { n: 3, path: `${O}/w`, mode: "write", scope: "session", applied: false, reason: "sealed" },
    ]);
  });

  it("S2 경로만 같고 모드가 다르면 표시하지 않는다", () => {
    const m = makeManifests();
    const store = new PathGrantStore({ manifests: m.source, notApplied: () => [{ path: O, mode: "read", reason: "stale" }] });
    store.add(KEY, [{ path: O, mode: "write" }], "persistent", "cli");
    expect(store.list(KEY)).toEqual([{ n: 1, path: O, mode: "write", scope: "persistent", applied: true }]);
  });

  it("PM-13 S3 적용 안 된 행이 섞여도 revoke(n) 은 list 의 n 번째를 지우고 번호는 다시 연속이다", () => {
    const m = makeManifests();
    const store = new PathGrantStore({ manifests: m.source, notApplied: () => [{ path: `${O}/b`, mode: "read", reason: "stale" }] });
    store.add(KEY, [{ path: `${O}/a`, mode: "read" }, { path: `${O}/b`, mode: "read" }, { path: `${O}/c`, mode: "read" }], "persistent", "cli");
    const second = store.list(KEY)[1]!;
    expect(second).toMatchObject({ applied: false, reason: "stale" });
    const result = store.revoke(KEY, 2);
    expect(result).toMatchObject({ ok: true, revoked: { path: second.path, mode: second.mode, scope: second.scope } });
    expect(store.list(KEY).map((g) => [g.n, g.path])).toEqual([[1, `${O}/a`], [2, `${O}/c`]]);
  });

  it("S4 list 는 포트를 그 세션 키로 한 번 부른다", () => {
    const m = makeManifests();
    const notApplied = vi.fn(() => []);
    const store = new PathGrantStore({ manifests: m.source, notApplied });
    store.list(KEY);
    expect(notApplied).toHaveBeenCalledTimes(1);
    expect(notApplied).toHaveBeenCalledWith(KEY);
  });
});

describe("PathGrantStore — updateManifest 로 새로 읽은 값을 고쳐 쓴다 (T-1206)", () => {
  const KEY = normalizeStoreSessionKey(DAILY);
  function realStore() {
    const projects = new ProjectStore({ dataDir: path.join(tmp, "data") });
    if (!projects.createProject({ name: "daily", tone: "concise and natural." }).ok) throw new Error("setup");
    const file = projects.manifestPath("daily");
    const persisted = (): string[] => {
      const m = projects.loadManifest("daily");
      return m.ok ? (m.value.grants ?? []).map((g) => `${g.path}:${g.mode}`) : [];
    };
    /** 바깥(다른 경로)에서 grant 를 하나 더 쓴다 — PathGrantStore 가 모르는 사이의 변경. */
    const addOutside = (p: string): void => {
      const m = projects.loadManifest("daily");
      if (!m.ok) throw new Error("setup");
      projects.saveManifest("daily", {
        ...m.value,
        grants: [...(m.value.grants ?? []), { path: p, mode: "read", grantedAt: "2026-07-01T00:00:00.000Z", via: "cli" }],
      });
    };
    return { projects, file, persisted, addOutside };
  }

  it("G1 이미 있는 grant 를 다시 영구 추가하면 project.json 을 쓰지 않는다 (inode·바이트 불변)", () => {
    const { projects, file } = realStore();
    const grants = new PathGrantStore({ notApplied: () => [], manifests: projects });
    grants.add(KEY, [{ path: O, mode: "write" }], "persistent", "cli");
    const before = { ino: fs.statSync(file).ino, text: fs.readFileSync(file, "utf-8") };
    expect(grants.add(KEY, [{ path: O, mode: "write" }], "persistent", "cli")).toEqual({ ok: true });
    expect(grants.add(KEY, [{ path: O, mode: "read" }], "persistent", "cli")).toEqual({ ok: true });
    expect(fs.statSync(file).ino).toBe(before.ino);
    expect(fs.readFileSync(file, "utf-8")).toBe(before.text);
  });

  it("G2 철회는 대상 path+mode 만 지우고 나머지는 순서까지 그대로 둔다", () => {
    const { projects, persisted } = realStore();
    const grants = new PathGrantStore({ notApplied: () => [], manifests: projects });
    grants.add(KEY, [{ path: `${O}/x`, mode: "read" }], "persistent", "cli");
    grants.add(KEY, [{ path: `${O}/y`, mode: "write" }, { path: `${O}/z`, mode: "read" }], "persistent", "cli");
    expect(grants.revoke(KEY, 2).ok).toBe(true);
    expect(persisted()).toEqual([`${O}/x:read`, `${O}/z:read`]);
  });

  it("G3 철회는 목록 뒤 바깥에서 추가된 grant 를 지우지 않는다", () => {
    const { projects, persisted, addOutside } = realStore();
    const grants = new PathGrantStore({ notApplied: () => [], manifests: projects });
    grants.add(KEY, [{ path: `${O}/a`, mode: "read" }], "persistent", "cli");
    const target = grants.list(KEY).find((g) => g.path === `${O}/a`)!;
    addOutside(`${O}/outside`);
    expect(grants.revoke(KEY, target.n).ok).toBe(true);
    expect(persisted()).toEqual([`${O}/outside:read`]);
  });

  it("G4 추가는 저장소를 만든 뒤 바깥에서 추가된 grant 를 보존한다", () => {
    const { projects, persisted, addOutside } = realStore();
    const grants = new PathGrantStore({ notApplied: () => [], manifests: projects });
    addOutside(`${O}/outside`);
    grants.add(KEY, [{ path: `${O}/mine`, mode: "write" }], "persistent", "cli");
    expect(persisted()).toEqual([`${O}/outside:read`, `${O}/mine:write`]);
  });

  it("G5 포트의 갱신 실패는 던지지 않고 io 로 돌아오며 persist_failed 를 남긴다 — 로그에 경로 없음", () => {
    const logger = new InMemoryStructuredLogger();
    const m = makeManifests();
    m.files.set("daily", manifest("daily", [{ path: O, mode: "read", grantedAt: "t", via: "cli" }]));
    const grants = new PathGrantStore({ notApplied: () => [],
      manifests: { loadManifest: m.source.loadManifest, updateManifest: () => ({ ok: false, reason: "io" }) },
      logger,
    });
    expect(grants.add(KEY, [{ path: `${O}/new`, mode: "write" }], "persistent", "cli")).toEqual({ ok: false, reason: "io" });
    expect(grants.revoke(KEY, 1)).toEqual({ ok: false, reason: "io" });
    const failed = logger.snapshot().filter((e) => e.event === "path_grant.persist_failed");
    expect(failed).toHaveLength(2);
    expect(failed.map((e) => e["reason"])).toEqual(["io", "io"]);
    expect(JSON.stringify(failed)).not.toContain(tmp);
  });

  it("G6 포트 타입에 전체 저장(saveManifest)이 없고 updateManifest 가 있다", () => {
    expectTypeOf<GrantManifestSource>().not.toHaveProperty("saveManifest");
    expectTypeOf<GrantManifestSource>().toHaveProperty("updateManifest");
  });
});

describe("createSessionApproval — 범위 제공·기록 (T-B24·T-B50·T-B54~T-B56)", () => {
  function setup(answer: ApprovalResult, trust: "live-owner" | "third-party" = "live-owner") {
    const m = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: m.source });
    const seen: ApprovalRequest[] = [];
    const port: ApprovalPort = {
      request: vi.fn(async (req: ApprovalRequest) => {
        seen.push(req);
        return answer;
      }),
    };
    const logger = new InMemoryStructuredLogger();
    const approve = createSessionApproval({
      port,
      store,
      sessionKey: normalizeStoreSessionKey(DAILY),
      channelType: () => "cli",
      runId: () => "run-1",
      trust: () => ({ reach: trust === "live-owner" ? "owner-only" : "third-party", trust }),
      logger,
    });
    return { ...m, store, seen, port, approve, logger };
  }
  const call = { kind: "path" as const, toolName: "write_file", accesses: [{ path: "/o/x", mode: "write" as const }] };

  it("T-B50 live-owner면 persistent를 제공하고, 아니면 뺀다", async () => {
    const owner = setup("once");
    await owner.approve(call);
    expect(owner.seen[0]!.scopes).toEqual(["once", "session", "persistent"]);
    const shared = setup("once", "third-party");
    await shared.approve(call);
    expect(shared.seen[0]!.scopes).toEqual(["once", "session"]);
  });

  it("T-B24 once는 아무것도 기록하지 않는다", async () => {
    const { approve, store, saves } = setup("once");
    expect(await approve(call)).toEqual({ granted: true, scope: "once" });
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([]);
    expect(saves).toEqual([]);
  });

  it("T-B55 session은 세션 저장소에 기록하고 granted 로그에 경로가 없다", async () => {
    const { approve, store, logger } = setup("session");
    expect(await approve(call)).toEqual({ granted: true, scope: "session" });
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: "/o/x", mode: "write" }]);
    const granted = logger.snapshot().filter((e) => e.event === "path_boundary.granted");
    expect(granted).toHaveLength(1);
    expect(JSON.stringify(granted)).not.toContain("/o/x");
  });

  it("T-B56 persistent는 매니페스트에 기록 — 삭제 승인은 쓰기 grant (D-B11-1)", async () => {
    const { approve, files } = setup("persistent");
    await approve({ kind: "path", toolName: "delete_file", accesses: [{ path: "/o/x", mode: "delete" }] });
    expect(files.get("daily")!.grants!.map((g) => g.mode)).toEqual(["write"]);
  });

  it("거부·표면 없음은 granted:false와 사유", async () => {
    expect(await setup("deny").approve(call)).toEqual({ granted: false, reason: "denied" });
    expect(await setup("unavailable").approve(call)).toEqual({ granted: false, reason: "unavailable" });
  });

  it("T-1929 C4 답 없음(unanswered)은 거부처럼 아무것도 기록하지 않고 사유만 다르다 — 로그 rule no-answer", async () => {
    const quiet = setup("unanswered");
    expect(await quiet.approve(call)).toEqual({ granted: false, reason: "unanswered" });
    expect(quiet.store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([]);
    expect(quiet.saves).toEqual([]);
    const rules = (s: ReturnType<typeof setup>) =>
      s.logger.snapshot().filter((e) => e.event === "path_boundary.denied").map((e) => e["rule"]);
    expect(rules(quiet)).toEqual(["no-answer"]);
    const denied = setup("deny");
    await denied.approve(call);
    expect(rules(denied)).toEqual(["user-denied"]);
  });

  // 2026-09-29 점검 F-5("bash 요청 1건에 path_boundary.ask 2건")는 read_file+bash 두 요청을 한 건으로 오독한 것으로 판정됐다
  // (2026-10-03 bash 단독 1건 실세션 재현: 거부·승인 모두 요청 1건 = ask 1건). 이중 로깅이 생기면 여기서 잡힌다.
  it("승인 요청 N회는 어떤 답이든 path_boundary.ask 로그 N건이다 — 요청당 정확히 1건", async () => {
    for (const answer of ["once", "session", "persistent", "deny", "unavailable"] as const) {
      const { approve, logger, port } = setup(answer);
      await approve(call);
      const asks = () => logger.snapshot().filter((e) => e.event === "path_boundary.ask");
      expect(asks(), answer).toHaveLength(1);
      expect(port.request, answer).toHaveBeenCalledTimes(1);
      await approve(call);
      expect(asks(), answer).toHaveLength(2);
      expect(port.request, answer).toHaveBeenCalledTimes(2);
    }
  });
});

/** "폴더 전체" 선택지 (명세 PM-09·PM-08·PM-07·PM-13, run 20261016_approval-folder-scope §5 F-20~F-29b). */
describe("createSessionApproval — 폴더 전체 선택지", () => {
  const FOLDER = "/o";
  const call = { kind: "path" as const, toolName: "write_file", accesses: [{ path: "/o/w1.txt", mode: "write" as const }] };

  function setup(
    answer: ApprovalAnswer,
    over: {
      trust?: "live-owner" | "third-party";
      folderFor?: (accesses: readonly { path: string; mode: "read" | "write" | "delete" }[]) => { folder: string; mode: "read" | "write" } | undefined;
    } = {},
  ) {
    const m = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: m.source });
    const seen: ApprovalRequest[] = [];
    const port: ApprovalPort = {
      request: vi.fn(async (req: ApprovalRequest) => {
        seen.push(req);
        return answer;
      }),
    };
    const trust = over.trust ?? "live-owner";
    const folderFor = vi.fn(over.folderFor ?? (() => ({ folder: FOLDER, mode: "write" as const })));
    const approve = createSessionApproval({
      port,
      store,
      sessionKey: normalizeStoreSessionKey(DAILY),
      channelType: () => "cli",
      runId: () => "run-1",
      trust: () => ({ reach: trust === "live-owner" ? "owner-only" : "third-party", trust }),
      folderFor,
      logger: new InMemoryStructuredLogger(),
    });
    return { ...m, store, seen, approve, folderFor };
  }

  it("PM-07 PM-05 F-20 후보가 있으면 폴더 선택지가 기존 선택지 뒤에 붙고 요청에 폴더가 실린다", async () => {
    const { approve, seen } = setup("once");
    await approve(call);
    expect(seen[0]!.scopes).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder"]);
    expect(pathOnly(seen[0]!)?.folder).toBe(FOLDER);
    expect(pathOnly(seen[0]!)?.accesses).toEqual(call.accesses);
    expect(seen[0]!.toolName).toBe("write_file");
  });

  it("F-21 live-owner 가 아니면 persistent-folder 는 없다", async () => {
    const { approve, seen } = setup("once", { trust: "third-party" });
    await approve(call);
    expect(seen[0]!.scopes).toEqual(["once", "session", "session-folder"]);
  });

  it("F-22 후보가 없으면 요청 모양이 지금과 같고 folder 키가 없다", async () => {
    const { approve, seen } = setup("once", { folderFor: () => undefined });
    await approve(call);
    expect(seen[0]!.scopes).toEqual(["once", "session", "persistent"]);
    expect("folder" in seen[0]!).toBe(false);
  });

  it("F-22b folderFor 를 주입하지 않은 조립은 지금과 같다", async () => {
    const m = makeManifests();
    const seen: ApprovalRequest[] = [];
    const approve = createSessionApproval({
      port: { request: async (req) => (seen.push(req), "once") },
      store: new PathGrantStore({ notApplied: () => [], manifests: m.source }),
      sessionKey: normalizeStoreSessionKey(DAILY),
      channelType: () => "cli",
      runId: () => undefined,
      trust: () => ({ reach: "owner-only", trust: "live-owner" }),
    });
    await approve(call);
    expect(seen[0]!.scopes).toEqual(["once", "session", "persistent"]);
    expect("folder" in seen[0]!).toBe(false);
  });

  it("PM-09 F-23 session-folder 는 폴더 하나를 세션 grant 로 기록하고 도구에는 session 을 돌려준다", async () => {
    const { approve, store, seen } = setup("session-folder");
    expect(await approve(call)).toEqual({ granted: true, scope: "session" });
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: FOLDER, mode: "write" }]);
    expect(seen).toHaveLength(1);
  });

  it("PM-08 F-24 persistent-folder 는 매니페스트에 기존 모양 그대로 기록하고 다시 읽어도 남는다", async () => {
    const { approve, files, source } = Object.assign(setup("persistent-folder"), {});
    expect(await approve(call)).toEqual({ granted: true, scope: "persistent" });
    const grants = files.get("daily")!.grants!;
    expect(grants).toHaveLength(1);
    expect(Object.keys(grants[0]!).sort()).toEqual(["grantedAt", "mode", "path", "via"]);
    expect(grants[0]).toMatchObject({ path: FOLDER, mode: "write", via: "cli" });
    const rebuilt = new PathGrantStore({ notApplied: () => [], manifests: source });
    expect(rebuilt.list(normalizeStoreSessionKey(DAILY)).map((g) => g.path)).toEqual([FOLDER]);
  });

  it("F-25 폴더는 요청 때 계산한 값으로 기록되고 folderFor 는 요청당 한 번만 불린다", async () => {
    let calls = 0;
    const { approve, store, folderFor } = setup("session-folder", {
      folderFor: () => (++calls === 1 ? { folder: FOLDER, mode: "write" } : { folder: "/other", mode: "write" }),
    });
    await approve(call);
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: FOLDER, mode: "write" }]);
    expect(folderFor).toHaveBeenCalledTimes(1);
  });

  it("PM-09 F-27b 파일 답(session)은 그대로 요청 경로 하나만 기록한다", async () => {
    const { approve, store } = setup("session");
    await approve(call);
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: "/o/w1.txt", mode: "write" }]);
  });

  it("PM-09 F-27c 한 프로젝트의 폴더 grant 는 다른 프로젝트 세션 목록에 없다", async () => {
    const { approve, store } = setup("persistent-folder");
    await approve(call);
    expect(store.list(normalizeStoreSessionKey("project:news:cli"))).toEqual([]);
  });

  it("PM-13 F-29b 폴더 grant 는 목록에 경로 한 줄로 나오고 철회하면 사라진다", async () => {
    const { approve, store } = setup("persistent-folder");
    await approve(call);
    expect(store.list(normalizeStoreSessionKey(DAILY))).toEqual([{ n: 1, path: FOLDER, mode: "write", scope: "persistent", applied: true }]);
    expect(store.revoke(normalizeStoreSessionKey(DAILY), 1).ok).toBe(true);
    expect(store.list(normalizeStoreSessionKey(DAILY))).toEqual([]);
  });

  it("F-29 once 는 폴더 선택지를 만들지 않아도 folder 를 기록하지 않는다", async () => {
    const { approve, store, files } = setup("once");
    await approve(call);
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([]);
    expect(files.get("daily")!.grants).toBeUndefined();
  });
});

/** Linux bash 의 없는 밖 쓰기 대상 — 단일 경로 승인을 내지 않는다 (명세 PM-05 수용한 한계·PM-07, T-026 D11). */
describe("createSessionApproval — singlePathGrantable (T-026 D11)", () => {
  const FOLDER = "/o";
  const bashCall = { kind: "bash" as const, toolName: "bash", command: "echo x > /o/new.txt", accesses: [{ path: "/o/new.txt", mode: "write" as const }] };
  const pathCall = { kind: "path" as const, toolName: "write_file", accesses: [{ path: "/o/new.txt", mode: "write" as const }] };

  function setup(over: { exists: boolean; folder: boolean }) {
    const m = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: m.source });
    const seen: ApprovalRequest[] = [];
    const logger = new InMemoryStructuredLogger();
    const approve = createSessionApproval({
      port: { request: async (req) => (seen.push(req), "session-folder") },
      store,
      sessionKey: normalizeStoreSessionKey(DAILY),
      channelType: () => "cli",
      runId: () => undefined,
      trust: () => ({ reach: "owner-only", trust: "live-owner" }),
      folderFor: () => (over.folder ? { folder: FOLDER, mode: "write" as const } : undefined),
      singlePathGrantable: singlePathGrantableOn("linux-bwrap", () => over.exists)!,
      logger,
    });
    return { approve, seen, store, logger };
  }

  it("PM-05 G-D11-1 대상이 있으면 지금과 같은 단일 경로 선택지", async () => {
    const { approve, seen } = setup({ exists: true, folder: true });
    await approve(bashCall);
    expect(seen[0]!.scopes).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder"]);
  });

  it("PM-07 G-D11-2 대상이 없으면 폴더 선택지만 — 단일 경로 선택지 0개", async () => {
    const { approve, seen, store } = setup({ exists: false, folder: true });
    expect(await approve(bashCall)).toEqual({ granted: true, scope: "session" });
    expect(seen[0]!.scopes).toEqual(["session-folder", "persistent-folder"]);
    expect(pathOnly(seen[0]!)?.folder).toBe(FOLDER);
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([{ path: FOLDER, mode: "write" }]);
  });

  it("PM-07 G-D11-3 대상이 없고 폴더도 못 내면 묻지 않고 unrealizable 로 거부", async () => {
    const { approve, seen, logger } = setup({ exists: false, folder: false });
    expect(await approve(bashCall)).toEqual({ granted: false, reason: "unrealizable" });
    expect(seen).toHaveLength(0);
    const denied = logger.snapshot().filter((e) => e.event === "path_boundary.denied");
    expect(denied).toHaveLength(1);
    expect(JSON.stringify(denied[0])).toContain("unrealizable");
  });

  it("PM-05 G-D11-5 파일 도구는 대상이 없어도 지금과 같은 단일 경로 선택지", async () => {
    const { approve, seen } = setup({ exists: false, folder: true });
    await approve(pathCall);
    expect(seen[0]!.scopes).toEqual(["once", "session", "persistent", "session-folder", "persistent-folder"]);
  });
});

/**
 * `/proc` grant 의 저장 모양 — run 20261103_t316-proc-self §5 S1~S4 (T-316, 명세 PM-05·PM-07).
 * bash 게이트가 판정하는 모양(`/proc` 은 적힌 그대로)으로 저장해야 다음 판정과 문자열이 맞는다.
 */
describe("PathGrantStore — /proc grant (T-316)", () => {
  it("PM-07 S1 bash 승인한 /proc/self/status 는 세션·영구 모두 적힌 그대로 저장된다", () => {
    const { source, files } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    const key = normalizeStoreSessionKey(DAILY);
    store.add(key, [{ path: "/proc/self/status", mode: "read" }], "session", "cli");
    store.add(key, [{ path: "/proc/self/status", mode: "read" }], "persistent", "cli");
    expect(store.sessionGrants(key)).toEqual([{ path: "/proc/self/status", mode: "read" }]);
    expect(files.get("daily")!.grants?.map((g) => g.path)).toEqual(["/proc/self/status"]);
    expect(JSON.stringify(store.list(key))).not.toContain(`/proc/${process.pid}`);
  });

  it("S2 파일 도구 grant — 링크 경로는 지금처럼 realpath 로 저장된다", () => {
    const real = path.join(O, "file.txt");
    fs.writeFileSync(real, "x");
    const link = path.join(tmp, "file-link");
    fs.symlinkSync(real, link);
    const { source } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    store.add(normalizeStoreSessionKey(DAILY), [{ path: link, mode: "read" }, { path: real, mode: "write" }], "session", "cli");
    expect(store.sessionGrants(normalizeStoreSessionKey(DAILY))).toEqual([
      { path: real, mode: "read" },
      { path: real, mode: "write" },
    ]);
  });

  it("S3 이미 /proc/<pid>/environ 으로 들어온 값은 그대로 — normalize 만, 더 풀지 않는다", () => {
    const { source } = makeManifests();
    const store = new PathGrantStore({ notApplied: () => [], manifests: source });
    const key = normalizeStoreSessionKey(DAILY);
    const pidPath = `/proc/${process.pid}/environ`;
    store.add(key, [{ path: pidPath, mode: "read" }, { path: `/proc/${process.pid}/./fd/../cmdline`, mode: "read" }], "session", "cli");
    expect(store.sessionGrants(key)).toEqual([
      { path: pidPath, mode: "read" },
      { path: `/proc/${process.pid}/cmdline`, mode: "read" },
    ]);
  });

  describe("S4 도구 간 분리", () => {
    let f: SharedZoneFixture;
    beforeEach(() => {
      f = makeSharedZoneFixture();
    });
    afterEach(() => f.cleanup());

    it("PM-05 S4 bash 의 /proc/self grant 는 파일 도구의 /proc/self 를 열지 않는다", () => {
      const { source } = makeManifests();
      const store = new PathGrantStore({ notApplied: () => [], manifests: source });
      const key = normalizeStoreSessionKey(f.sessionKey);
      store.add(key, [{ path: "/proc/self/environ", mode: "read" }], "session", "cli");
      const boundary = f.boundary({ sessionGrants: store.sessionGrants(key) });

      // 셸의 모양(적힌 그대로)은 grant 로 열린다 — 다시 묻지 않는다.
      const shell = decidePathTier(
        { path: "/proc/self/environ", mode: "read" },
        boundary.spec,
        boundary.grants,
        { opener: "shell" },
      );
      expect(shell.tier).toBe("free");

      // 파일 도구는 Gateway 프로세스에서 경로를 연다 — `/proc` 는 Gateway 자신이라 grant 와 무관하게 봉인된다(T-319).
      const declared = toAbsolute(f.projectDir, "/proc/self/environ", f.homeDir);
      const fileTool = decidePathTier({ path: declared, mode: "read" }, boundary.spec, boundary.grants);
      expect(fileTool).toEqual({ tier: "hard", rule: "gateway-process-path" });
    });
  });
});

describe("T-1826 EQ-PG 영구 승인 제시 — 신뢰 등급 셋", () => {
  it.each([
    ["live-owner", ["once", "session", "persistent"]],
    ["deferred-owner", ["once", "session"]],
    ["third-party", ["once", "session"]],
  ] as const)("T-1826 EQ-PG %s → %j", async (trust, scopes) => {
    const m = makeManifests();
    const seen: ApprovalRequest[] = [];
    const approve = createSessionApproval({
      port: { request: async (req: ApprovalRequest) => { seen.push(req); return "once" as ApprovalAnswer; } },
      store: new PathGrantStore({ notApplied: () => [], manifests: m.source }),
      sessionKey: normalizeStoreSessionKey(DAILY),
      channelType: () => "cli",
      runId: () => "run-1",
      trust: () => ({ reach: trust === "third-party" ? "third-party" : "owner-only", trust }),
      logger: new InMemoryStructuredLogger(),
    });
    await approve({ kind: "path", toolName: "write_file", accesses: [{ path: "/o/x", mode: "write" }] });
    expect(seen[0]!.scopes).toEqual(scopes);
  });
});

describe("경로·명령 창의 글 (T-2039)", () => {
  function setup(answer: ApprovalResult) {
    const seen: ApprovalRequest[] = [];
    const store = new PathGrantStore({ notApplied: () => [], manifests: makeManifests().source });
    const approve = createSessionApproval({
      port: { request: async (req) => (seen.push(req), answer) },
      store,
      sessionKey: normalizeStoreSessionKey("project:daily:cli:main"),
      channelType: () => "cli",
      runId: () => undefined,
      trust: () => ({ reach: "owner-only", trust: "live-owner" }),
    });
    return { seen, approve, grants: () => store.sessionGrants(normalizeStoreSessionKey("project:daily:cli:main")) };
  }
  const path = "/opt/a\n허용됨: /\u202eb";

  it("PM-05 S1 창의 경로는 한 줄로 드러나고, 권한은 원래 경로로 남는다", async () => {
    const t = setup("session");
    await t.approve({ kind: "path", toolName: "read_file", accesses: [{ path, mode: "read" }] });
    expect(pathOnly(t.seen[0]!)?.accesses).toEqual([{ path: "/opt/a⟨U+000A⟩허용됨: /⟨U+202E⟩b", mode: "read" }]);
    expect(t.grants()).toEqual([{ path, mode: "read" }]);
    const denied = setup("deny");
    await denied.approve({ kind: "path", toolName: "read_file", accesses: [{ path, mode: "read" }] });
    expect(denied.grants()).toEqual([]);
  });

  it("PM-05 S2 창의 명령은 안 보이는 문자를 드러내고, 보통 명령은 그대로다", async () => {
    const t = setup("once");
    const request = { kind: "bash" as const, toolName: "bash", accesses: [{ path: "/opt/x", mode: "read" as const }], command: "cat x\u200b\nrm y" };
    await t.approve(request);
    expect(pathOnly(t.seen[0]!)?.command).toBe("│ cat x⟨U+200B⟩\n│ rm y");
    expect(request.command).toBe("cat x\u200b\nrm y");
    await t.approve({ ...request, command: "cat '한글 파일.txt' 👍" });
    expect(pathOnly(t.seen[1]!)?.command).toBe("cat '한글 파일.txt' 👍");
  });
});
