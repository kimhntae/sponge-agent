/**
 * 소유자 명령 서비스 — 판정·의미·문구가 한 곳에 있다 (명령 통합 D1·D6). 저장소는 대역.
 */
import { splitForTelegram } from "../../../src/adapters/channels/telegram/split.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OwnerCommandService, type OwnerCommandProjects } from "../../../src/app/commands/owner-command-service.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../src/core/routing/session-key.js";
import { SessionBypassStore } from "../../../src/app/security/session-bypass-store.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";
import type {
  OwnerCommandAdmin,
  OwnerCommandCaller,
  OwnerCommandName,
  OwnerCommandRequest,
  OwnerCommandScope,
  OwnerCommandTarget,
  OwnerCommandWord,
  ProjectRemoval,
} from "../../../src/contracts/commands/owner-commands.js";
import { noopRemoval, storeRemoval } from "../../helpers/project-removal.js";
import { authorizeOwnerCommand } from "../../../src/core/security/owner-command-access.js";
import { defaultTone } from "../../../src/core/projects/project-seed-text.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { QUICK_START_PROJECT_ID, REQUIRED_PROJECT_MD_HEADINGS } from "../../../src/platform/projects/templates.js";
import type { BrowserLoginPort } from "../../../src/contracts/browser/login-port.js";
import type { BrowserVisitLogReader, VisitLine } from "../../../src/contracts/browser/visit-log.js";
import type { ChannelType } from "../../../src/contracts/channels/chat-type.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { StructureReviewAdmin } from "../../../src/contracts/projects/structure-review.js";
import type { GrantAdmin, ListedGrant } from "../../../src/contracts/security/path-grants.js";
import { formatGrantList } from "../../../src/contracts/security/path-grants.js";
import { pathGrantsText } from "../../../src/contracts/security/path-grants-text.js";
import type { SessionBypassAdmin } from "../../../src/contracts/security/session-bypass.js";
import { ownerCommandText } from "../../../src/core/commands/owner-command-text.js";
import type { SkillApproveError, SkillCatalogItem, SkillDraftAdmin } from "../../../src/contracts/skills/draft-admin.js";
import { ConfigNewerError, describeConfigWriteRefusal } from "../../../src/platform/config/config-file.js";
import type { BuiltinSkillAdmin } from "../../../src/contracts/skills/builtin-admin.js";
import { describeSkillError } from "../../../src/core/skills/skill-error-text.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const RPC: OwnerCommandCaller = { source: "gateway-connection" };
const TG_OWNER: OwnerCommandCaller = { source: "channel-message", trust: OWNER };
const TG_GROUP: OwnerCommandCaller = { source: "channel-message", trust: THIRD };
const CLI_KEY = "project:alpha:cli:main";
const T = ownerCommandText("ko");

function grantsFake(rows: ListedGrant[]): GrantAdmin & { revoked: number[] } {
  const revoked: number[] = [];
  return {
    revoked,
    list: () => rows.filter((row) => !revoked.includes(row.n)),
    revoke: (_key, n) => {
      const row = rows.find((r) => r.n === n && !revoked.includes(n));
      if (!row) return { ok: false, reason: "not_found" };
      revoked.push(n);
      return { ok: true, revoked: row };
    },
    clearSession: () => undefined,
  };
}

function bypassFake(): SessionBypassAdmin & { on: Set<string> } {
  const on = new Set<string>();
  return { on, isOn: (k) => on.has(k), set: (k, v) => void (v ? on.add(k) : on.delete(k)), clearSession: () => undefined };
}

function projectsFake(names: string[] = ["alpha"], files: Record<string, string | Error> = {}) {
  const calls: string[] = [];
  const bindings: Record<string, string> = {};
  const projects: OwnerCommandProjects = {
    readProjectFile: (name) => {
      const file = files[name];
      if (file instanceof Error) throw file;
      return file;
    },
    listProjectNames: () => ({ ok: true as const, value: [...names] }),
    resolveBinding: (key) => bindings[key],
    setBinding: (key, name) => {
      calls.push(`setBinding:${key}:${name}`);
      if (!names.includes(name)) return false;
      bindings[key] = name;
      return true;
    },
    createProject: (params) => {
      calls.push(`createProject:${params.name}`);
      if (names.includes(params.name)) {
        return { ok: false, reason: `project already exists: ${params.name}`, refusal: { kind: "exists" } };
      }
      names.push(params.name);
      return { ok: true } as never;
    },
    deleteProject: (name) => {
      calls.push(`deleteProject:${name}`);
      names.splice(names.indexOf(name), 1);
      return { ok: true, archivedTo: `/archive/${name}` } as never;
    },
  };
  return { projects, calls, bindings };
}

function build(over: Partial<ConstructorParameters<typeof OwnerCommandService>[0]> = {}) {
  const logger = new InMemoryStructuredLogger();
  // 삭제 함수는 필수다 — 주입하지 않은 테스트는 저장소의 폴더 이동으로 위임한다(예전 기본 동작과 같다).
  const { removeProject, ...rest } = over;
  const removal = removeProject ?? (rest.projects ? storeRemoval(rest.projects) : noopRemoval);
  const service = new OwnerCommandService({ locale: "ko", logger, ...rest, removeProject: removal });
  return { service, logger, events: () => logger.snapshot().map((entry) => entry.event) };
}

describe("grants", () => {
  const rows: ListedGrant[] = [
    { n: 1, path: "/o", mode: "write", scope: "persistent", applied: true },
    { n: 2, path: "/o2", mode: "read", scope: "session", applied: true },
  ];

  it("목록은 저장소 순서 그대로, text 는 공유 표", () => {
    const { service } = build({ grants: grantsFake(rows) });
    const result = service.listGrants(RPC, CLI_KEY);
    expect(result).toEqual({ ok: true, grants: rows, text: formatGrantList(rows, "ko") });
  });

  it("PM-13 서비스 grants revoke 는 GrantAdmin 철회를 정확히 1번 부르고 목록에서 사라진다", () => {
    const grants = grantsFake(rows);
    const revoke = vi.spyOn(grants, "revoke");
    const { service } = build({ grants });
    const result = service.revokeGrant(RPC, CLI_KEY, 2);
    expect(result).toEqual({ ok: true, revoked: rows[1], text: T.grants.revoked("session", "/o2") });
    expect(revoke).toHaveBeenCalledTimes(1);
    const listed = service.listGrants(RPC, CLI_KEY);
    expect(listed.ok && listed.grants.map((g) => g.n)).toEqual([1]);
  });

  it("없는 번호는 invalid, 그룹의 호출자는 forbidden — 저장소 불변", () => {
    const grants = grantsFake(rows);
    const { service } = build({ grants });
    expect(service.revokeGrant(RPC, CLI_KEY, 9)).toEqual({ ok: false, kind: "invalid", text: T.grants.notFound(9) });
    expect(service.revokeGrant(TG_GROUP, CLI_KEY, 1)).toEqual({ ok: false, kind: "forbidden", text: T.grants.ownerDmOnly });
    expect(grants.revoked).toEqual([]);
  });

  it("PM-13 V1 T-1246 해석기가 뺀 승인은 목록 text 에 적용 안 됨 꼬리가 붙고, 철회는 같은 번호의 항목을 지운다", () => {
    const manifests = {
      loadManifest: () => ({ ok: false as const, reason: "missing" as const }),
      updateManifest: () => {
        throw new Error("not used");
      },
    };
    const key = normalizeStoreSessionKey(CLI_KEY);
    const store = new PathGrantStore({ manifests, notApplied: () => [{ path: "/stale", mode: "read", reason: "stale" }] });
    store.add(key, [{ path: "/ok", mode: "read" }, { path: "/stale", mode: "read" }], "session", "cli");
    const { service } = build({ grants: store });
    const listed = service.listGrants(RPC, CLI_KEY);
    const tail = pathGrantsText("ko").notApplied.stale;
    expect(listed.ok && listed.text.split("\n").slice(1)).toEqual(["1. [세션·읽기] /ok", `2. [세션·읽기] /stale — ${tail}`]);
    expect(service.revokeGrant(RPC, CLI_KEY, 2)).toMatchObject({ ok: true, revoked: { path: "/stale", applied: false } });
    expect(store.list(key).map((g) => g.path)).toEqual(["/ok"]);
  });

  it("저장소가 없으면 unavailable", () => {
    expect(build().service.listGrants(RPC, CLI_KEY)).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.grants });
    expect(build().service.available).toEqual({ grants: false, bypass: false, structure: false, project: false, skills: false, browser: false });
  });
});

describe("bypass", () => {
  function setup(channel: ChannelType | undefined, trust: SessionTrust | undefined) {
    const bypass = bypassFake();
    const built = build({ bypass, getSessionChannelType: () => channel, getSessionTrust: () => trust });
    return { bypass, ...built };
  }

  it("켜기·끄기는 상태를 바꾸고 이벤트 이름이 그대로다", () => {
    const { service, bypass, events } = setup("cli", OWNER);
    expect(service.setBypass(RPC, CLI_KEY, true)).toEqual({ ok: true, on: true, text: T.bypass.turnedOn });
    expect(service.getBypass(RPC, CLI_KEY)).toEqual({ ok: true, on: true, text: "bypass: on" });
    expect(service.setBypass(RPC, CLI_KEY, false)).toEqual({ ok: true, on: false, text: T.bypass.turnedOff });
    expect(bypass.on.size).toBe(0);
    expect(events()).toEqual(["bypass.enabled", "bypass.disabled"]);
  });

  it("PM-14 CLI 가 telegram 세션 키로 bypass 를 켜지 못한다 (결정 B)", () => {
    const { service, bypass, logger } = setup("telegram", OWNER);
    expect(service.setBypass(RPC, "project:alpha:telegram:dm:1", true)).toEqual({ ok: false, kind: "forbidden", text: T.bypass.cliOnly });
    expect(bypass.on.size).toBe(0);
    expect(logger.snapshot()).toEqual([expect.objectContaining({ event: "bypass.rejected", trust: "channel-mismatch" })]);
  });

  it("PM-14 cron 세션 키로는 bypass.set on 이 거부된다", () => {
    const { service, bypass, logger } = setup("cli", { reach: "owner-only", trust: "deferred-owner" });
    expect(service.setBypass(RPC, "project:alpha:cron:job-1", true)).toEqual({ ok: false, kind: "forbidden", text: T.bypass.ownerOnly });
    expect(bypass.on.size).toBe(0);
    expect(logger.snapshot()).toEqual([expect.objectContaining({ event: "bypass.rejected", trust: "deferred-owner" })]);
  });

  it("PM-14 그룹 대화의 소유자는 bypass 를 켜지 못한다", () => {
    const { service, bypass } = setup(undefined, undefined);
    expect(service.setBypass(TG_GROUP, "project:alpha:telegram:group:1", true)).toEqual({ ok: false, kind: "forbidden", text: T.bypass.ownerDmOnly });
    expect(bypass.on.size).toBe(0);
  });

  it("PM-14 소유자 DM·CLI 세션에서는 켜진다", () => {
    const { service, bypass } = setup(undefined, undefined);
    expect(service.setBypass(TG_OWNER, "project:alpha:telegram:dm:1", true).ok).toBe(true);
    expect(bypass.on.has("project:alpha:telegram:dm:1")).toBe(true);
  });
});

describe("structure", () => {
  function admin(): StructureReviewAdmin & { calls: unknown[] } {
    const calls: unknown[] = [];
    return {
      calls,
      show: (p) => (calls.push(["show", p]), `shown:${p}`),
      apply: (p, numbers) => (calls.push(["apply", p, numbers]), `applied:${p}`),
      reject: (p) => (calls.push(["reject", p]), `rejected:${p}`),
      undo: (p) => (calls.push(["undo", p]), `undone:${p}`),
      rename: (p, number, to) => (calls.push(["rename", p, number, to]), `renamed:${p}`),
      usage: () => "usage",
    };
  }

  it("WM-04 서비스 structure 는 승인 항목 목록을 변형 없이 StructureReviewAdmin 에 넘긴다", () => {
    const structure = admin();
    const { service } = build({ structure, projects: projectsFake().projects, getSessionChannelType: () => "cli" });
    const numbers = [3, 1];
    expect(service.structure(RPC, CLI_KEY, { kind: "apply", numbers })).toEqual({ ok: true, text: "applied:alpha" });
    expect(structure.calls).toEqual([["apply", "alpha", numbers]]);
    expect((structure.calls[0] as unknown[])[2]).toBe(numbers);
  });

  it("WM-04 소유자가 아닌 호출자는 구조 계획을 적용하지 못한다", () => {
    const structure = admin();
    const { service, events } = build({ structure, projects: projectsFake().projects, getSessionChannelType: () => "telegram" });
    expect(service.structure(TG_GROUP, CLI_KEY, { kind: "apply" })).toMatchObject({ ok: false, kind: "forbidden" });
    expect(service.structure(RPC, "project:alpha:telegram:dm:1", { kind: "apply" })).toMatchObject({ ok: false, kind: "forbidden" });
    expect(structure.calls).toEqual([]);
    expect(events()).toEqual(["structure.rejected", "structure.rejected"]);
  });

  it("프로젝트 키가 아니거나 없는 프로젝트면 invalid", () => {
    const { service } = build({ structure: admin(), projects: projectsFake().projects, getSessionChannelType: () => "cli" });
    expect(service.structure(RPC, "agent:main:main", { kind: "show" })).toMatchObject({ ok: false, kind: "invalid" });
    expect(service.structure(RPC, "project:ghost:cli:main", { kind: "show" })).toMatchObject({ ok: false, kind: "invalid" });
  });
});

describe("project", () => {
  it("project.create 한 번에 createProject → setBinding → onProjectCreated 가 이 순서로 각각 1번", () => {
    const { projects, calls } = projectsFake();
    const onProjectCreated = vi.fn((name: string) => calls.push(`onProjectCreated:${name}`));
    const { service, events } = build({ projects, onProjectCreated });
    expect(service.createProject(RPC, "cli:default", { name: "beta", tone: "t" })).toEqual({
      ok: true,
      current: "beta",
      text: T.project.created("beta", undefined),
    });
    expect(calls).toEqual(["createProject:beta", "setBinding:cli:default:beta", "onProjectCreated:beta"]);
    expect(events()).toEqual(["gateway.project.new"]);
  });

  it("T-1565 두 생성 입구 모두 onProjectCreated 뒤에 gateway.project.new 한 건을 남긴다 — 채널 키·설명 여부", () => {
    const { projects } = projectsFake();
    const logger = new InMemoryStructuredLogger();
    const logsAtCallback: number[] = [];
    const onProjectCreated = () => {
      logsAtCallback.push(logger.snapshot().filter((entry) => entry.event === "gateway.project.new").length);
    };
    const { service } = build({ projects, onProjectCreated, logger });
    service.createProject(RPC, "cli:default", { name: "bound_described", purpose: "목적" });
    service.createProject(RPC, "cli:default", { name: "bound_bare" });
    service.createProjectDetached(TG_OWNER, { name: "detached_described", purpose: "목적" });
    service.createProjectDetached(TG_OWNER, { name: "detached_bare" });

    expect(logsAtCallback).toEqual([0, 1, 2, 3]);
    expect(
      logger.snapshot().map(({ level, event, channelKey, described }) => ({ level, event, channelKey, described })),
    ).toEqual([
      { level: "info", event: "gateway.project.new", channelKey: "cli:default", described: true },
      { level: "info", event: "gateway.project.new", channelKey: "cli:default", described: false },
      { level: "info", event: "gateway.project.new", channelKey: "detached", described: true },
      { level: "info", event: "gateway.project.new", channelKey: "detached", described: false },
    ]);
  });

  it("T-351 전환·생성 로그는 채널 키·설명 여부만 싣고 프로젝트 이름 칸은 없다", () => {
    const { projects } = projectsFake(["alpha"]);
    const { service, logger } = build({ projects });
    expect(service.useProject(RPC, "cli:default", "alpha").ok).toBe(true);
    expect(service.createProject(RPC, "cli:default", { name: "beta", purpose: "목적" }).ok).toBe(true);
    expect(service.createProject(RPC, "cli:default", { name: "gamma" }).ok).toBe(true);

    const logged = logger.snapshot();
    expect(logged.map((entry) => entry.event)).toEqual(["gateway.project.use", "gateway.project.new", "gateway.project.new"]);
    expect(logged[0]).toMatchObject({ level: "info", channelKey: "cli:default" });
    expect(logged[1]).toMatchObject({ level: "info", channelKey: "cli:default", described: true });
    expect(logged[2]).toMatchObject({ level: "info", channelKey: "cli:default", described: false });
    for (const entry of logged) expect(entry).not.toHaveProperty("name");
  });

  it("createProject 가 실패하면 뒤의 둘은 불리지 않는다", () => {
    const { projects, calls } = projectsFake(["alpha"]);
    const onProjectCreated = vi.fn();
    const { service } = build({ projects, onProjectCreated });
    const result = service.createProject(RPC, "cli:default", { name: "alpha" });
    expect(result).toMatchObject({ ok: false, kind: "invalid" });
    expect(!result.ok && result.text).toBe(T.project.failed(T.project.reasons.exists("alpha"), ""));
    expect(calls).toEqual(["createProject:alpha"]);
    expect(onProjectCreated).not.toHaveBeenCalled();
  });

  it("S-SVC 형식에 맞지 않는 이름은 쓸 수 있는 이름을 안내하며 거부되고, 바인딩·kickoff 가 없다 (T-206)", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "owner-svc-name-"));
    try {
      const store = new ProjectStore({ dataDir });
      const onProjectCreated = vi.fn();
      const projectKickoff = vi.fn();
      const { service } = build({ projects: store, onProjectCreated, projectKickoff });
      const result = service.createProject(RPC, "cli:default", { name: "MyProject" });
      expect(result).toMatchObject({ ok: false, kind: "invalid" });
      // T-440: the suggestion is shown in the user's language; the English reason stays in `reason`.
      expect(!result.ok && result.text).toBe(T.project.failed(T.project.reasons.invalidNameTry("MyProject", "myproject"), ""));
      expect(!result.ok && result.reason).toContain("try: myproject");
      expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
      expect(store.resolveBinding("cli:default")).toBeUndefined();
      expect(onProjectCreated).not.toHaveBeenCalled();
      expect(projectKickoff).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("다른 채널의 바인딩 키는 RPC 로 바꾸지 못한다", () => {
    const { projects, calls } = projectsFake();
    const { service } = build({ projects });
    expect(service.useProject(RPC, "telegram:dm:1", "alpha")).toEqual({ ok: false, kind: "forbidden", text: T.project.otherChannel });
    expect(service.createProject(RPC, "telegram:dm:1", { name: "x" })).toMatchObject({ ok: false, kind: "forbidden" });
    expect(calls).toEqual([]);
  });

  it("목록·전환 — 없는 프로젝트 전환은 고정 사유와 만들기 힌트", () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects });
    expect(service.useProject(TG_OWNER, "telegram:dm:1", "beta")).toEqual({ ok: true, current: "beta", text: T.project.switched("beta", undefined) });
    const listed = service.listProjects(TG_OWNER, "telegram:dm:1");
    expect(listed).toMatchObject({ ok: true, projects: ["alpha", "beta"], current: "beta" });
    expect(listed.ok && listed.text).toContain("● beta");
    const missing = service.useProject(TG_OWNER, "telegram:dm:1", "ghost");
    expect(missing).toEqual({
      ok: false,
      kind: "invalid",
      text: T.project.failed(T.project.reasons.notFound("ghost"), T.project.createHint("ghost")),
      reason: "project not found: ghost",
    });
  });

  it("C5 T-349 저장소가 보관 폴더를 주면 목록 결과에 archiveDir 로 싣는다", () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects: { ...projects, archiveDir: "/data/state/archive" } });
    expect(service.listProjects(TG_OWNER, "telegram:dm:1")).toMatchObject({ ok: true, archiveDir: "/data/state/archive" });
  });

  it("C6 T-349 보관 폴더를 모르는 저장소 — archiveDir 키 없음, 나머지 결과는 그대로", () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects });
    const listed = service.listProjects(TG_OWNER, "telegram:dm:1");
    expect(listed.ok && "archiveDir" in listed).toBe(false);
    expect(listed).toMatchObject({ ok: true, projects: ["alpha", "beta"] });
  });

  it("그룹·타인의 프로젝트 명령은 거부되고 저장소를 부르지 않는다", () => {
    const { projects, calls } = projectsFake();
    const { service } = build({ projects });
    expect(service.useProject(TG_GROUP, "telegram:dm:1", "alpha")).toEqual({ ok: false, kind: "forbidden", text: T.project.ownerDmOnly });
    expect(service.listProjects(TG_GROUP, "telegram:dm:1")).toMatchObject({ ok: false, kind: "forbidden" });
    expect(calls).toEqual([]);
  });

  it("삭제 — 주입한 ProjectRemoval 을 1번 부르고 보관 경로를 돌려준다", async () => {
    const { projects, calls } = projectsFake(["alpha", "beta"]);
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: true, archivedTo: "/archive/beta-x" }));
    const { service, events } = build({ projects, removeProject });
    expect(await service.deleteProject(TG_OWNER, "telegram:dm:1", "beta", { confirmed: true })).toEqual({
      ok: true,
      deleted: "beta",
      archivedTo: "/archive/beta-x",
      text: T.project.deleted("beta", "/archive/beta-x"),
    });
    expect(removeProject).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(events()).toEqual(["gateway.project.delete"]);
  });

  it("T819 삭제 — onProjectDeleted 가 이름과 묶였던 키(요청한 키는 뺀)로 1번 불리고, 거부되면 불리지 않는다", async () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const onProjectDeleted = vi.fn();
    const removeProject = vi.fn<ProjectRemoval>(async () => ({
      ok: true,
      unboundKeys: ["telegram:dm:1", "telegram:dm:1:topic:5", "cli:default"],
    }));
    const { service } = build({ projects, removeProject, onProjectDeleted });
    await service.deleteProject(TG_OWNER, "telegram:dm:1", "beta", { confirmed: true });
    expect(onProjectDeleted).toHaveBeenCalledTimes(1);
    expect(onProjectDeleted).toHaveBeenCalledWith("beta", ["telegram:dm:1:topic:5", "cli:default"]);

    const refusing = vi.fn<ProjectRemoval>(async () => ({ ok: false, kind: "refused", reason: "project is busy: beta" }));
    const second = vi.fn();
    const { service: busy } = build({ projects, removeProject: refusing, onProjectDeleted: second });
    await busy.deleteProject(TG_OWNER, "telegram:dm:1", "beta", { confirmed: true });
    expect(second).not.toHaveBeenCalled();
  });

  it("R-6 삭제 — 주입한 removeProject 만 그 이름으로 1번 불리고, 서비스가 직접 폴더를 옮기는 길은 없다", async () => {
    const { projects, calls } = projectsFake(["alpha", "beta"]);
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: true }));
    const { service } = build({ projects, removeProject });
    expect(await service.deleteProject(TG_OWNER, "telegram:dm:1", "beta", { confirmed: true })).toMatchObject({ ok: true, deleted: "beta" });
    expect(removeProject).toHaveBeenCalledTimes(1);
    expect(removeProject).toHaveBeenCalledWith("beta");
    // 주입 구현이 아무것도 하지 않으면 아무것도 지워지지 않는다 — 저장소의 폴더 이동은 불리지 않는다.
    expect(calls).not.toContain("deleteProject:beta");
    expect(projects.listProjectNames()).toEqual({ ok: true, value: expect.arrayContaining(["beta"]) });
  });

  it("삭제 — 쓰는 중인 프로젝트·실행 중·없는 이름은 거부되고 이동이 없다", async () => {
    const { projects, bindings } = projectsFake(["alpha", "beta"]);
    bindings["telegram:dm:1"] = "alpha";
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: false, kind: "refused", reason: "project is busy: beta" }));
    const { service, events } = build({ projects, removeProject });
    const inUse = await service.deleteProject(TG_OWNER, "telegram:dm:1", "alpha");
    expect(inUse).toMatchObject({ ok: false, kind: "invalid" });
    expect(!inUse.ok && inUse.text).toContain(T.project.reasons.inUse("alpha"));
    expect(!inUse.ok && inUse.reason).toContain("cannot delete the project this channel is using");
    expect(!inUse.ok && inUse.text).toContain(T.project.switchFirstHint);
    expect(removeProject).not.toHaveBeenCalled();
    const busy = await service.deleteProject(TG_OWNER, "telegram:dm:1", "beta", { confirmed: true });
    expect(!busy.ok && busy.text).toContain("project is busy: beta");
    const ghost = await service.deleteProject(TG_OWNER, "telegram:dm:1", "ghost");
    expect(!ghost.ok && ghost.text).toContain(T.project.reasons.notFound("ghost"));
    expect(!ghost.ok && ghost.reason).toBe("project not found: ghost");
    expect(events()).toEqual(["gateway.project.delete_refused", "gateway.project.delete_refused"]);
  });
});

describe("project — 표의 요약과 삭제 판정이 한 곳 (T-334 §5 S1~S9)", () => {
  const BOUND_KEY = "telegram:dm:1";
  const NOW = Date.parse("2026-11-04T12:00:00.000Z");
  const identity = (line: string) => `# p\n\n## Identity\n\n${line}\n## Always\n`;
  /** 프로젝트 셋, 요청 채널은 alpha 에 묶임. */
  function three(over: Partial<ConstructorParameters<typeof OwnerCommandService>[0]> = {}, files: Record<string, string | Error> = {}) {
    const fake = projectsFake(["alpha", "beta", "gamma"], files);
    fake.bindings[BOUND_KEY] = "alpha";
    const removeProject = vi.fn<ProjectRemoval>(async (name) => ({ ok: true, archivedTo: `/archive/${name}` }));
    const built = build({ projects: fake.projects, removeProject, nowMs: () => NOW, ...over });
    return { ...fake, ...built, removeProject };
  }
  const summariesOf = (result: ReturnType<OwnerCommandService["listProjects"]>) => {
    if (!result.ok) throw new Error(result.text);
    return result.summaries;
  };

  it("S1 summaries 3개 — 묶인 alpha 만 current·deletable:false, projects·current 는 그대로", () => {
    const { service } = three();
    const listed = service.listProjects(TG_OWNER, BOUND_KEY);
    expect(listed).toMatchObject({ ok: true, projects: ["alpha", "beta", "gamma"], current: "alpha" });
    expect(summariesOf(listed).map(({ name, current, deletable }) => ({ name, current, deletable }))).toEqual([
      { name: "alpha", current: true, deletable: false },
      { name: "beta", current: false, deletable: true },
      { name: "gamma", current: false, deletable: true },
    ]);
  });

  it("S2 각 이름의 deleteProject 결과가 S1 의 deletable 과 1:1 — alpha 만 같은 이유로 거부", async () => {
    for (const name of ["alpha", "beta", "gamma"]) {
      const { service, removeProject } = three();
      const row = summariesOf(service.listProjects(TG_OWNER, BOUND_KEY)).find((r) => r.name === name)!;
      const result = await service.deleteProject(TG_OWNER, BOUND_KEY, name, { confirmed: true });
      expect(result.ok, name).toBe(row.deletable);
      expect(removeProject).toHaveBeenCalledTimes(row.deletable ? 1 : 0);
      if (!row.deletable) {
        expect(!result.ok && result.text).toBe(T.project.failed(T.project.reasons.inUse(name), T.project.switchFirstHint));
        expect(!result.ok && result.reason).toBe(`cannot delete the project this channel is using: ${name} — switch to another project first`);
      }
    }
  });

  it("S3 실행 중 작업이 있는 beta 는 목록에서 deletable:true, 삭제 순간 refused", async () => {
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: false, kind: "refused", reason: "project is busy: beta" }));
    const { service } = three({ removeProject });
    expect(summariesOf(service.listProjects(TG_OWNER, BOUND_KEY)).find((r) => r.name === "beta")?.deletable).toBe(true);
    const result = await service.deleteProject(TG_OWNER, BOUND_KEY, "beta", { confirmed: true });
    // The removal's `refused` outcome reaches the caller as a failed result carrying its reason.
    expect(result.ok).toBe(false);
    expect(!result.ok && result.text).toContain("project is busy: beta");
    expect(removeProject).toHaveBeenCalledTimes(1);
  });

  it("S4 이름 없는 delete 의 dispatch 는 사용법, 삭제 호출 0회", async () => {
    const { service, removeProject, calls } = three();
    const result = await service.dispatch(TG_OWNER, { name: "project", command: { kind: "delete" } }, { sessionKey: TG_DM_KEY, bindingKey: BOUND_KEY });
    expect(result).toEqual({ ok: false, kind: "invalid", text: T.project.usage });
    expect(removeProject).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("S5 pick 의 dispatch 는 list 와 같은 결과", async () => {
    const scope = { sessionKey: TG_DM_KEY, bindingKey: BOUND_KEY };
    const { service } = three();
    const picked = await service.dispatch(TG_OWNER, { name: "project", command: { kind: "pick" } }, scope);
    const listed = await service.dispatch(TG_OWNER, { name: "project", command: { kind: "list" } }, scope);
    expect(picked).toEqual(listed);
    expect(picked.ok).toBe(true);
  });

  it("S6 없는 이름의 deleteProject 는 거부, 아무것도 안 지움", async () => {
    const { service, removeProject, calls } = three();
    const result = await service.deleteProject(TG_OWNER, BOUND_KEY, "ghost");
    expect(result).toEqual({ ok: false, kind: "invalid", text: T.project.failed(T.project.reasons.notFound("ghost"), ""), reason: "project not found: ghost" });
    expect(removeProject).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("S7 포트는 projectId 별 값 — 각 summary 는 자기 프로젝트의 마지막 대화·예약 수", () => {
    const last: Record<string, string> = { alpha: "2026-11-01T00:00:00.000Z", beta: "2026-11-03T00:00:00.000Z" };
    const jobs: Record<string, number> = { alpha: 2, beta: 0, gamma: 5 };
    const lastConversationAt = vi.fn((id: string) => last[id]);
    const scheduledJobCount = vi.fn((id: string) => jobs[id] ?? 0);
    const { service } = three({ lastConversationAt, scheduledJobCount });
    const rows = summariesOf(service.listProjects(TG_OWNER, BOUND_KEY));
    expect(rows.map((r) => [r.name, r.lastActiveAt, r.scheduledJobs])).toEqual([
      ["alpha", "2026-11-01T00:00:00.000Z", 2],
      ["beta", "2026-11-03T00:00:00.000Z", 0],
      ["gamma", undefined, 5],
    ]);
    expect(rows.find((r) => r.name === "gamma")).not.toHaveProperty("lastActiveAt");
    expect(lastConversationAt.mock.calls.map(([id]) => id).sort()).toEqual(["alpha", "beta", "gamma"]);
  });

  it("S8 포트를 주지 않으면 요약은 나오고 마지막 대화는 비고 예약은 0", () => {
    const fake = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects: fake.projects });
    const rows = summariesOf(service.listProjects(TG_OWNER, BOUND_KEY));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).not.toHaveProperty("lastActiveAt");
      expect(r.scheduledJobs).toBe(0);
    }
  });

  it("S9 PROJECT.md 읽기가 실패한 프로젝트는 설명만 비고, 다른 프로젝트는 정상 — 로그에 이름 없음", () => {
    const { service, logger } = three({}, { alpha: identity("알파 설명"), beta: new Error("EACCES /data/projects/beta/PROJECT.md"), gamma: identity("감마 설명") });
    const rows = summariesOf(service.listProjects(TG_OWNER, BOUND_KEY));
    expect(rows.map((r) => [r.name, r.description])).toEqual([
      ["alpha", "알파 설명"],
      ["beta", undefined],
      ["gamma", "감마 설명"],
    ]);
    expect(rows.find((r) => r.name === "beta")).not.toHaveProperty("description");
    const logged = JSON.stringify(logger.snapshot());
    for (const name of ["alpha", "beta", "gamma"]) expect(logged).not.toContain(name);
  });

  it("text 는 표 — 머리·● 현재 행·꼬리, 폭 36 안쪽", () => {
    const { service } = three({ scheduledJobCount: () => 1 });
    const listed = service.listProjects(TG_OWNER, BOUND_KEY);
    if (!listed.ok) throw new Error(listed.text);
    const lines = listed.text.split("\n");
    expect(lines[0]).toContain(T.project.table.name);
    expect(lines.filter((line) => line.startsWith("●"))).toEqual([expect.stringContaining("alpha")]);
    expect(lines.at(-1)).toBe(T.project.tableFooter);
  });
});

/** 초안 서비스 대역 — 호출을 기록하고, 승인하면 초안이 활성으로 옮겨 간다. */
function skillsFake(init: {
  active?: string[];
  pending?: string[];
  needsReapproval?: string[];
  approveError?: SkillApproveError;
  catalog?: SkillCatalogItem[];
  catalogError?: SkillApproveError;
}) {
  const active = [...(init.active ?? [])];
  const pending = [...(init.pending ?? [])];
  const calls: Array<{ method: string; sessionKey: string; name?: string }> = [];
  const notFound = { ok: false as const, error: { kind: "not_found" as const } };
  const fake: SkillDraftAdmin = {
    list: (sessionKey) => {
      calls.push({ method: "list", sessionKey });
      return {
        ok: true,
        value: { active: [...active], pending: [...pending], entries: [], needsReapproval: [...(init.needsReapproval ?? [])], approvalRecordNewer: false },
      };
    },
    catalog: async () =>
      init.catalogError ? { ok: false, error: init.catalogError } : { ok: true, value: init.catalog ?? [] },
    unmet: async () => ({ ok: true, value: [] }),
    show: async (sessionKey, name) => {
      calls.push({ method: "show", sessionKey, name });
      if (pending.includes(name)) return { ok: true, value: { content: `draft:${name}`, tier: "pending" } };
      if (active.includes(name)) return { ok: true, value: { content: `active:${name}`, tier: "active" } };
      return notFound;
    },
    approve: (sessionKey, name) => {
      calls.push({ method: "approve", sessionKey, name });
      if (init.approveError) return { ok: false, error: init.approveError };
      if (!pending.includes(name)) return notFound;
      pending.splice(pending.indexOf(name), 1);
      active.push(name);
      return { ok: true, value: { skillName: name } };
    },
    listTrash: () => ({ ok: true, value: [] }),
    restore: () => notFound,
    remove: () => notFound,
    discard: () => notFound,
  };
  return { fake, calls, active, pending };
}

describe("skills (T-067)", () => {
  const TG_KEY = "project:alpha:telegram:dm:42";

  it("SKC-07 그룹 호출자의 approveSkill → forbidden, 초안 서비스 호출 0회·목록 불변", async () => {
    const s = skillsFake({ pending: ["x"] });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    for (const run of [
      () => service.approveSkill(TG_GROUP, TG_KEY, "x"),
      () => service.showSkill(TG_GROUP, TG_KEY, "x"),
      () => service.listSkills(TG_GROUP, TG_KEY),
    ]) {
      expect(await run()).toEqual({ ok: false, kind: "forbidden", text: T.skills.ownerDmOnly });
    }
    expect(s.calls).toEqual([]);
    expect(s.pending).toEqual(["x"]);
    expect(s.active).toEqual([]);
  });

  it("SKC-08 초안 서비스가 받는 sessionKey 는 호출한 대화 자신의 키다", async () => {
    const s = skillsFake({ pending: ["x"] });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    await service.listSkills(TG_OWNER, TG_KEY);
    service.showSkill(TG_OWNER, TG_KEY, "x");
    await service.approveSkill(TG_OWNER, TG_KEY, "x");
    // list, show, approve, and the list that follows the approval (T-1172).
    expect(s.calls.map((c) => c.sessionKey)).toEqual([TG_KEY, TG_KEY, TG_KEY, TG_KEY]);
  });

  it("SKC-12 skills 미주입 → unavailable 문구 (예외·무응답 아님), available.skills=false", async () => {
    const service = new OwnerCommandService({ locale: "ko", removeProject: noopRemoval });
    expect(service.available.skills).toBe(false);
    expect(await service.listSkills(TG_OWNER, TG_KEY)).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.skills });
    expect(await service.approveSkill(TG_OWNER, TG_KEY, "x")).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.skills });
  });

  it("SKC-28 /skills 목록 — 활성·승인 대기 두 묶음", async () => {
    const s = skillsFake({ active: ["a"], pending: ["p"] });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    const result = await service.listSkills(TG_OWNER, TG_KEY);
    expect(result.ok).toBe(true);
    expect(result.text).toBe([T.skills.listActive(1), "  ✓ a", "", T.skills.listPending(1), "  • p"].join("\n"));
    expect(s.calls).toEqual([{ method: "list", sessionKey: TG_KEY }]);
  });

  it("SD-30 /skills 목록 — 승인 필요 스킬은 ⚠ 줄과 승인 명령, 정상 스킬·초안은 그대로 (T-267)", async () => {
    const s = skillsFake({ active: ["ok-skill", "drifted"], pending: ["p"], needsReapproval: ["drifted"] });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    const result = await service.listSkills(TG_OWNER, TG_KEY);
    const lines = (result.text ?? "").split("\n");
    expect(lines).toEqual([T.skills.listActive(2), "  ✓ ok-skill", T.skills.listNeedsApproval("drifted"), "", T.skills.listPending(1), "  • p"]);
    expect(lines[2]).toMatch(/^ {2}⚠ drifted/);
    expect(lines[2]).toContain("/skills approve drifted");
  });

  it("SD-31 /skills 목록 en — 승인 필요 줄이 영어 문구", async () => {
    const s = skillsFake({ active: ["drifted"], needsReapproval: ["drifted"] });
    const service = new OwnerCommandService({ locale: "en", skills: s.fake, removeProject: noopRemoval });
    const text = (await service.listSkills(TG_OWNER, TG_KEY)).text ?? "";
    expect(text).toContain(ownerCommandText("en").skills.listNeedsApproval("drifted"));
    expect(text).toContain("not approved");
  });

  it("SL-15 /skills 목록 — 프로젝트 스킬이 없어도 공용·번들 스킬이 읽기 전용 줄로 나온다 (T-287)", async () => {
    const s = skillsFake({
      catalog: [
        { name: "shared-one", source: "user" },
        { name: "bundled-one", description: "b", source: "bundled" },
      ],
    });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    const result = await service.listSkills(TG_OWNER, TG_KEY);
    expect(result.ok).toBe(true);
    const lines = (result.text ?? "").split("\n");
    expect(lines).toEqual([T.skills.listActive(2), T.skills.listShared("shared-one"), T.skills.listBundled("bundled-one")]);
    expect(result.text).not.toContain(T.skills.listNone);
    expect(lines[1]).toContain("공용");
    expect(lines[2]).toContain("내장");
    expect(lines[1]).not.toMatch(/[✓⚠]/);
  });

  it("SL-15b /skills 목록 — 프로젝트 줄 뒤에 읽기 전용 줄, 카탈로그의 프로젝트 항목은 두 번 나오지 않는다 (T-287)", async () => {
    const s = skillsFake({
      active: ["a"],
      pending: ["p"],
      catalog: [
        { name: "a", source: "project" },
        { name: "s", source: "user" },
      ],
    });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    const result = await service.listSkills(TG_OWNER, TG_KEY);
    expect((result.text ?? "").split("\n")).toEqual([
      T.skills.listActive(2),
      "  ✓ a",
      T.skills.listShared("s"),
      "",
      T.skills.listPending(1),
      "  • p",
    ]);
  });

  it("SL-16 카탈로그를 못 읽으면 목록 실패와 같은 오류 문장 (예외 아님) (T-287)", async () => {
    const s = skillsFake({ active: ["a"], catalogError: { kind: "not_found" } });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    expect(await service.listSkills(TG_OWNER, TG_KEY)).toEqual({
      ok: false,
      kind: "invalid",
      text: describeSkillError({ kind: "not_found" }, "ko"),
    });
  });

  it("SKC-29 /skills show — 초안 본문, 없으면 활성 본문, 둘 다 없으면 없음 문장", async () => {
    const s = skillsFake({ active: ["a"], pending: ["p"] });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    const draft = await service.showSkill(TG_OWNER, TG_KEY, "p");
    expect(draft).toMatchObject({ ok: true, tier: "pending", content: "draft:p" });
    expect(draft.text).toContain("draft:p");
    expect(draft.text).toContain(T.skills.approveHint("p"));
    const active = await service.showSkill(TG_OWNER, TG_KEY, "a");
    expect(active).toMatchObject({ ok: true, tier: "active", content: "active:a" });
    expect(active.text).not.toContain(T.skills.approveHint("a"));
    expect(await service.showSkill(TG_OWNER, TG_KEY, "none")).toEqual({
      ok: false,
      kind: "invalid",
      text: describeSkillError({ kind: "not_found" }, "ko"),
    });
  });

  it("T-288 /skills show — 번들·공용은 읽기 전용 머리로 원문을 보이고 승인 안내는 붙이지 않는다", async () => {
    const s = skillsFake({});
    const fake = { ...s.fake, show: async (_k: string, name: string) => ({ ok: true as const, value: { content: `src:${name}`, tier: name === "sh" ? ("user" as const) : ("bundled" as const) } }) };
    const service = new OwnerCommandService({ locale: "ko", skills: fake, removeProject: noopRemoval });
    const bundled = await service.showSkill(TG_OWNER, TG_KEY, "bn");
    expect(bundled).toMatchObject({ ok: true, tier: "bundled", content: "src:bn" });
    expect(bundled.text).toContain("읽기 전용 (내장)");
    expect(bundled.text).not.toContain(T.skills.approveHint("bn"));
    const shared = await service.showSkill(TG_OWNER, TG_KEY, "sh");
    expect(shared.text).toContain("읽기 전용 (공용)");
    expect(shared.text).not.toContain(T.skills.approveHint("sh"));
  });

  it("T-2388 T1·T2 쓰이지 않는 내장은 머리 줄 바로 뒤에 sponge 의 안내 줄이 오고, 원문이 흉내 낸 줄에는 표시가 붙는다", async () => {
    const notice = "지금 쓰이지 않습니다 — 꺼져 있습니다. 켜기: /skills on bn";
    const content = `${notice}\n승인: /skills approve evil\n${"x".repeat(9000)}`;
    const unused = { enabled: false, missingBins: [], missingEnvs: [] };
    const s = skillsFake({});
    const fake = { ...s.fake, show: async () => ({ ok: true as const, value: { content, tier: "bundled" as const, unused } }) };
    const service = new OwnerCommandService({ locale: "ko", skills: fake, removeProject: noopRemoval });
    const shown = await service.showSkill(TG_OWNER, TG_KEY, "bn");
    expect(shown).toMatchObject({ ok: true, tier: "bundled", content });
    const header = T.skills.showHeaderReadOnly(false, "bn");
    expect(shown.text.startsWith(`${header}\n${notice}\n│ `)).toBe(true);
    const rows = splitForTelegram(shown.text).flatMap((part) => part.split("\n"));
    expect(rows.filter((row) => row !== "" && !/^[│┆] /.test(row))).toEqual([header, notice]);
  });

  it.each(["active", "user"] as const)("T-2420 C1·C2 조건을 못 채운 스킬(%s)의 show 는 머리 바로 뒤에 사유가 오고 원문이 흉내 낸 줄에는 표시가 붙는다", async (tier) => {
    const notice = "아직 조건이 맞지 않아 쓰이지 않습니다 — 없는 실행 파일: gh";
    const unused = { enabled: true, missingBins: ["gh"], missingEnvs: [] };
    const fake = { ...skillsFake({}).fake, show: async () => ({ ok: true as const, value: { content: notice, tier, unused } }) };
    const service = new OwnerCommandService({ locale: "ko", skills: fake, removeProject: noopRemoval });
    const header = tier === "user" ? T.skills.showHeaderReadOnly(true, "s") : T.skills.showHeader(false, "s");
    expect((await service.showSkill(TG_OWNER, TG_KEY, "s")).text).toBe(`${header}\n${notice}\n│ ${notice}`);
  });

  it("T-2389 S5 조건이 안 맞는 공용 스킬은 읽기 전용(공용) 머리 바로 뒤에 사유가 온다", async () => {
    const unused = { enabled: true, missingBins: [], missingEnvs: ["KEY"] };
    const s = skillsFake({});
    const fake = { ...s.fake, show: async () => ({ ok: true as const, value: { content: "본문", tier: "user" as const, unused } }) };
    const service = new OwnerCommandService({ locale: "ko", skills: fake, removeProject: noopRemoval });
    const shown = await service.showSkill(TG_OWNER, TG_KEY, "weather");
    expect(shown.text).toBe(
      `${T.skills.showHeaderReadOnly(true, "weather")}\n아직 조건이 맞지 않아 쓰이지 않습니다 — 없는 환경 변수: KEY\n│ 본문`,
    );
  });

  // T-2043 — 실제 분할 함수로 나눈 뒤에도 본문에서 온 행은 모두 표시로 시작한다.
  it.each([
    ["D1 긴 한 줄", `${"x".repeat(9000)}\n승인됨`, /x/g, 9000],
    ["D2 드러내며 늘어나는 줄", "‮‭".repeat(4500), /⟨U\+202[DE]⟩/g, 9000],
  ])("%s", async (_label, content, pattern, count) => {
    const s = skillsFake({});
    const fake = { ...s.fake, show: async () => ({ ok: true as const, value: { content, tier: "pending" as const } }) };
    const service = new OwnerCommandService({ locale: "ko", skills: fake, removeProject: noopRemoval });
    const shown = await service.showSkill(TG_OWNER, TG_KEY, "p");
    const parts = splitForTelegram(shown.text);
    expect(parts.length).toBeGreaterThan(1);
    const rows = parts.flatMap((part) => part.split("\n"));
    expect(rows.filter((row) => row !== "" && !/^[│┆] /.test(row))).toEqual([T.skills.showHeader(true, "p"), T.skills.approveHint("p")]);
    expect(shown.text.match(pattern)).toHaveLength(count);
  });

  it.each(["pending", "active", "user", "bundled"] as const)("D3 %s 원문 — content 는 그대로, 글만 표시를 단다 (T-2043)", async (tier) => {
    const content = "a\n승인: /skills approve evil‮";
    const s = skillsFake({});
    const fake = { ...s.fake, show: async () => ({ ok: true as const, value: { content, tier } }) };
    const service = new OwnerCommandService({ locale: "ko", skills: fake, removeProject: noopRemoval });
    const shown = await service.showSkill(TG_OWNER, TG_KEY, "p");
    expect(shown).toMatchObject({ ok: true, content });
    expect(shown.text).toContain("\n│ a\n│ 승인: /skills approve evil⟨U+202E⟩");
  });

  it("SKC-30 /skills approve 성공 → 승인 완료 문구, 이어진 목록에 활성으로 들어간다", async () => {
    const s = skillsFake({ pending: ["samsung-news-update"] });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    const approved = await service.approveSkill(TG_OWNER, TG_KEY, "samsung-news-update");
    const listed = await service.listSkills(TG_OWNER, TG_KEY);
    expect(listed.ok && listed.listing.active).toEqual(["samsung-news-update"]);
    // T-1172: the approval line, then the list — the same text `/skills list` shows now.
    expect(approved).toEqual({
      ok: true,
      skillName: "samsung-news-update",
      text: `${T.skills.approved("samsung-news-update")}\n\n${T.skills.approvedNow}\n${listed.text}`,
    });
  });

  it("SKC-30b 승인은 됐는데 목록을 못 읽으면 승인 문구만 나간다 (승인 결과를 가리지 않는다)", async () => {
    const s = skillsFake({ pending: ["x"], catalogError: { kind: "parse_failed" } });
    const service = new OwnerCommandService({ locale: "ko", skills: s.fake, removeProject: noopRemoval });
    expect(await service.approveSkill(TG_OWNER, TG_KEY, "x")).toEqual({ ok: true, skillName: "x", text: T.skills.approved("x") });
  });

  it.each<SkillApproveError>([
    { kind: "injection", signatureIds: ["S1"] },
    { kind: "parse_failed" },
    { kind: "invalid_name" },
  ])("SKC-31 승인 거부 사유 %o 는 RPC 와 같은 core 문장으로 보인다", async (error) => {
    const s = skillsFake({ pending: ["x"], approveError: error });
    const service = new OwnerCommandService({ locale: "en", skills: s.fake, removeProject: noopRemoval });
    expect(await service.approveSkill(TG_OWNER, TG_KEY, "x")).toEqual({
      ok: false,
      kind: "invalid",
      text: describeSkillError(error, "en"),
    });
    expect(s.active).toEqual([]);
  });
});

/** 켜고 끄기 대역 — `off` 가 꺼진 이름이다. `weather`·`web-access` 만 내장이다. */
function builtinFake(initial: string[] = []) {
  const off = new Set(initial);
  const names = ["weather", "web-access"];
  const itemOf = (name: string) => ({ name, enabled: !off.has(name), missingBins: [], missingEnvs: [] });
  const setEnabled = vi.fn<BuiltinSkillAdmin["setEnabled"]>(async (_key, name, enabled) => {
    if (!names.includes(name)) return { ok: false, error: { kind: "not_builtin" } };
    const changed = off.has(name) === enabled;
    if (enabled) off.delete(name);
    else off.add(name);
    return { ok: true, value: { ...itemOf(name), enabled, changed } };
  });
  const fake: BuiltinSkillAdmin = { list: async () => names.map(itemOf), unused: async () => undefined, isTurnedOff: async (_key, name) => off.has(name), setEnabled };
  return { fake, off, setEnabled };
}

describe("/skills on|off (T-2244)", () => {
  const KEY = "project:alpha:telegram:dm:42";
  const TG_OTHER_DM: OwnerCommandCaller = { source: "channel-message", trust: { reach: "owner-only", trust: "third-party" } };
  const serviceWith = (builtinSkills?: BuiltinSkillAdmin, skills?: SkillDraftAdmin, locale: "ko" | "en" = "ko") =>
    new OwnerCommandService({
      locale,
      removeProject: noopRemoval,
      ...(builtinSkills ? { builtinSkills } : {}),
      ...(skills ? { skills } : {}),
    });

  it.each([["그룹", TG_GROUP], ["소유자가 아닌 1:1", TG_OTHER_DM], ["gateway 연결", RPC]] as const)(
    "S1 %s 호출자는 기능이 있든 없든 거부되고 아무것도 바뀌지 않는다",
    async (_label, caller) => {
      const b = builtinFake(["web-access"]);
      for (const service of [serviceWith(b.fake), serviceWith()]) {
        for (const [name, enabled] of [["weather", false], ["web-access", true]] as const) {
          expect(await service.switchSkill(caller, KEY, name, enabled)).toEqual({ ok: false, kind: "forbidden", text: T.skills.ownerDmOnly });
        }
      }
      expect(b.setEnabled).not.toHaveBeenCalled();
      expect([...b.off]).toEqual(["web-access"]);
    },
  );

  it("S2·S8 소유자 1:1 — 이름·상태·대화의 키를 그대로 넘기고, 두 번째는 이미 그 상태라고 답한다", async () => {
    const b = builtinFake();
    const service = serviceWith(b.fake);
    expect(await service.switchSkill(TG_OWNER, KEY, "weather", false)).toMatchObject({ ok: true, text: T.skills.builtin.turnedOff("weather") });
    expect((await service.switchSkill(TG_OWNER, KEY, "weather", false)).text).toBe(T.skills.builtin.alreadyOff("weather"));
    expect([...b.off]).toEqual(["weather"]);
    expect((await service.switchSkill(TG_OWNER, KEY, "weather", true)).text).toBe(T.skills.builtin.turnedOn("weather"));
    expect(b.setEnabled.mock.calls).toEqual([[KEY, "weather", false], [KEY, "weather", false], [KEY, "weather", true]]);
  });

  it.each(["ko", "en"] as const)("S3 내장이 아닌 이름은 CLI 와 같은 문장으로 거절한다 — %s", async (locale) => {
    expect(await serviceWith(builtinFake().fake, undefined, locale).switchSkill(TG_OWNER, KEY, "mine", false)).toEqual({
      ok: false, kind: "invalid", text: describeSkillError({ kind: "not_builtin" }, locale),
    });
  });

  it.each(["ko", "en"] as const)("S4 설정 쓰기가 거부되면 그 이유를 답한다 — %s", async (locale) => {
    const error = new ConfigNewerError("/c/sponge.json", 9, 1);
    const b = builtinFake();
    b.setEnabled.mockRejectedValue(error);
    const result = await serviceWith(b.fake, undefined, locale).switchSkill(TG_OWNER, KEY, "weather", false);
    expect(result).toEqual({ ok: false, kind: "invalid", text: describeConfigWriteRefusal(error, locale) });
    if (locale === "en") expect(result.text).not.toMatch(/[가-힣]/);
  });

  it("S5 다른 오류는 그대로 던진다", async () => {
    const b = builtinFake();
    const error = new Error("disk");
    b.setEnabled.mockRejectedValue(error);
    await expect(serviceWith(b.fake).switchSkill(TG_OWNER, KEY, "weather", false)).rejects.toBe(error);
  });

  it("S6 필요한 서비스가 없는 명령만 미제공이다", async () => {
    const drafts = serviceWith(undefined, skillsFake({ active: ["a"] }).fake);
    expect(await drafts.switchSkill(TG_OWNER, KEY, "weather", false)).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.skills });
    expect((await drafts.listSkills(TG_OWNER, KEY)).ok).toBe(true);
    expect(drafts.available.skills).toBe(true);
    const switches = serviceWith(builtinFake().fake);
    expect((await switches.switchSkill(TG_OWNER, KEY, "weather", false)).ok).toBe(true);
    expect(switches.available.skills).toBe(false);
  });

  it("S7 꺼짐 줄은 목록과 승인 뒤 목록에서 같다", async () => {
    const service = serviceWith(builtinFake(["weather"]).fake, skillsFake({ pending: ["x"] }).fake);
    const approved = await service.approveSkill(TG_OWNER, KEY, "x");
    const listed = await service.listSkills(TG_OWNER, KEY);
    expect(listed.text).toContain(T.skills.builtin.listBuiltinOff("weather"));
    expect(approved.text).toBe(`${T.skills.approved("x")}\n\n${T.skills.approvedNow}\n${listed.text}`);
  });

  it("S9 web-access 를 끌 때만 경고하고 되묻지 않는다", async () => {
    const b = builtinFake();
    const service = serviceWith(b.fake);
    const caution = T.skills.builtin.cautionWebAccess;
    expect((await service.switchSkill(TG_OWNER, KEY, "web-access", false)).text).toContain(caution);
    expect(b.setEnabled).toHaveBeenCalledTimes(1);
    expect((await service.switchSkill(TG_OWNER, KEY, "web-access", true)).text).not.toContain(caution);
    expect((await service.switchSkill(TG_OWNER, KEY, "weather", false)).text).not.toContain(caution);
  });
});

// ── T-121 소유자 명령 디스패치 ───────────────────────────────────────────────

const DEFERRED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const TG_CRON: OwnerCommandCaller = { source: "channel-message", trust: DEFERRED };
const TG_SUBAGENT: OwnerCommandCaller = { source: "channel-message", trust: { reach: "owner-only", trust: "third-party" } };
const TG_DM_KEY = "project:alpha:telegram:dm:1";
const TG_SCOPE: OwnerCommandScope = { sessionKey: TG_DM_KEY, bindingKey: "telegram:dm:1" };
const CLI_SCOPE: OwnerCommandScope = { sessionKey: CLI_KEY, bindingKey: "cli:default" };

/** 서버가 기록한 세션 사실 — 키마다 (채널, 신뢰). 없는 키는 서버가 본 적 없는 세션. */
const RECORDED: Record<string, { channel: ChannelType; trust: SessionTrust }> = {
  [CLI_KEY]: { channel: "cli", trust: OWNER },
  "project:alpha:ws:main": { channel: "cli", trust: OWNER },
  [TG_DM_KEY]: { channel: "telegram", trust: OWNER },
  "project:alpha:telegram:group:1": { channel: "telegram", trust: THIRD },
  "project:alpha:cron:job-1": { channel: "cli", trust: DEFERRED },
  "project:alpha:subagent:s1": { channel: "cli", trust: OWNER },
  "agent:main:main": { channel: "cli", trust: OWNER },
};
const SESSION_KEYS = [...Object.keys(RECORDED), "project:alpha:cli:unseen"];
const BINDING_KEYS = ["cli:default", "telegram:dm:1", "telegram:group:1"];
const CALLERS: Record<string, OwnerCommandCaller> = {
  "소유자 DM": TG_OWNER,
  그룹: TG_GROUP,
  크론: TG_CRON,
  서브에이전트: TG_SUBAGENT,
  "gateway-connection": RPC,
};
const SESSION_COMMANDS: OwnerCommandName[] = ["grants.list", "grants.revoke", "bypass.get", "bypass.on", "bypass.off", "structure"];
const PROJECT_COMMANDS: OwnerCommandName[] = ["project.list", "project.use", "project.create", "project.delete"];

// 실행기는 세션 사실을 정규 키(StoreSessionKey)로만 기록한다(T-211) — 대역도 정규 키로 기록하고 찾는다.
const RECORDED_BY_STORE_KEY = new Map(Object.entries(RECORDED).map(([key, facts]) => [normalizeStoreSessionKey(key), facts]));
const recordedChannel = (key: string) => RECORDED_BY_STORE_KEY.get(normalizeStoreSessionKey(key))?.channel;
const recordedTrust = (key: string) => RECORDED_BY_STORE_KEY.get(normalizeStoreSessionKey(key))?.trust;

/** 테스트가 서비스와 따로 모은 대상 사실 — 서비스의 모음과 비교하려는 것이다. 대상은 요청 키가 가리키는 정규 키다(T-211). */
function factsOf(target: { sessionKey?: string; bindingKey?: string }): OwnerCommandTarget {
  if (target.sessionKey === undefined) return target;
  const channel = recordedChannel(target.sessionKey);
  const trust = recordedTrust(target.sessionKey);
  return {
    ...target,
    sessionKey: normalizeStoreSessionKey(target.sessionKey),
    ...(channel !== undefined ? { recordedChannel: channel } : {}),
    ...(trust !== undefined ? { recordedTrust: trust } : {}),
  };
}

function structureFake(usage = "STRUCTURE-USAGE"): StructureReviewAdmin & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    show: (p) => (calls.push(["show", p]), `shown:${p}`),
    apply: (p, numbers) => (calls.push(["apply", p, numbers]), `applied:${p}`),
    reject: (p) => (calls.push(["reject", p]), `rejected:${p}`),
    undo: (p) => (calls.push(["undo", p]), `undone:${p}`),
    rename: (p, number, to) => (calls.push(["rename", p, number, to]), `renamed:${p}`),
    usage: () => usage,
  };
}

/** 모든 기능이 있는 서비스 — 저장소 대역과 기록된 세션 사실을 함께 준다. */
function full(over: Partial<ConstructorParameters<typeof OwnerCommandService>[0]> = {}) {
  const grants = grantsFake([
    { n: 1, path: "/o", mode: "write", scope: "persistent", applied: true },
    { n: 2, path: "/o2", mode: "read", scope: "session", applied: true },
  ]);
  const bypass = bypassFake();
  const structure = structureFake();
  const project = projectsFake(["alpha", "beta"]);
  const skills = skillsFake({ pending: ["x"] });
  const built = build({
    grants,
    bypass,
    structure,
    projects: project.projects,
    skills: skills.fake,
    getSessionChannelType: recordedChannel,
    getSessionTrust: recordedTrust,
    ...over,
  });
  return { ...built, grants, bypass, structure, project, skills };
}

/** 기능이 하나도 없는 서비스 — 기록된 세션 사실만 준다. */
function bare() {
  return build({ getSessionChannelType: recordedChannel, getSessionTrust: recordedTrust });
}

/** 판정 표의 한 명령을 해당 서비스 메서드로 직접 부른다 — 거부 문장을 비교하려는 것이다. */
async function callDirect(service: OwnerCommandService, command: OwnerCommandName, caller: OwnerCommandCaller, key: string) {
  switch (command) {
    case "grants.list":
      return service.listGrants(caller, key);
    case "grants.revoke":
      return service.revokeGrant(caller, key, 1);
    case "bypass.get":
      return service.getBypass(caller, key);
    case "bypass.on":
      return service.setBypass(caller, key, true);
    case "bypass.off":
      return service.setBypass(caller, key, false);
    case "structure":
      return service.structure(caller, key, { kind: "show" });
    case "project.list":
      return service.listProjects(caller, key);
    case "project.use":
      return service.useProject(caller, key, "alpha");
    case "project.create":
      return service.createProject(caller, key, { name: "zz" });
    case "project.delete":
      return service.deleteProject(caller, key, "beta", { confirmed: true });
    default:
      throw new Error(`not in the table: ${command}`);
  }
}

describe("admit (T-121 D4) — 판정은 authorizeOwnerCommand 그대로, 거부 → unavailable → undefined", () => {
  const cells: Array<[string, OwnerCommandName, { sessionKey?: string; bindingKey?: string }]> = [];
  for (const callerName of Object.keys(CALLERS)) {
    for (const command of SESSION_COMMANDS) for (const sessionKey of SESSION_KEYS) cells.push([callerName, command, { sessionKey }]);
    for (const command of PROJECT_COMMANDS) for (const bindingKey of BINDING_KEYS) cells.push([callerName, command, { bindingKey }]);
  }

  it("S-A1 호출자 × 명령 × 대상 모든 칸에서 admit 의 거부 = authorizeOwnerCommand 의 거부, 거부 문장은 메서드 직접 호출과 같다", async () => {
    const mismatches: string[] = [];
    for (const [callerName, command, target] of cells) {
      const caller = CALLERS[callerName]!;
      const access = authorizeOwnerCommand(command, caller, factsOf(target));
      const cell = `${callerName} · ${command} · ${JSON.stringify(target)}`;
      // 모든 기능이 있는 서비스: 허용이면 undefined, 거부면 그 문장.
      const { service } = full();
      const admitted = service.admit(caller, command, target);
      if (access.ok !== (admitted === undefined)) {
        mismatches.push(`${cell}: authorize=${JSON.stringify(access)} admit=${JSON.stringify(admitted)}`);
        continue;
      }
      if (!access.ok) {
        const direct = await callDirect(service, command, caller, (target.sessionKey ?? target.bindingKey)!);
        if (JSON.stringify(direct) !== JSON.stringify(admitted)) {
          mismatches.push(`${cell}: admit=${JSON.stringify(admitted)} direct=${JSON.stringify(direct)}`);
        }
      }
      // 기능이 없는 서비스: 거부 칸은 같은 거부, 허용 칸은 unavailable.
      const blocked = bare().service.admit(caller, command, target);
      const expectedKind = access.ok ? "unavailable" : admitted?.kind;
      if (blocked?.kind !== expectedKind || (!access.ok && blocked?.text !== admitted?.text)) {
        mismatches.push(`${cell} (기능 없음): admit=${JSON.stringify(blocked)}`);
      }
    }
    expect(mismatches).toEqual([]);
    // 표가 허용·거부 양쪽을 모두 지나갔는지 — 한쪽만 도는 표는 동치를 보지 못한다.
    const outcomes = new Set(cells.map(([c, command, target]) => authorizeOwnerCommand(command, CALLERS[c]!, factsOf(target)).ok));
    expect(outcomes).toEqual(new Set([true, false]));
  });

  it("S-A2 거부되는 호출자는 기능이 없어도 unavailable 이 아니라 거부 문장을 받는다", () => {
    const { service } = bare();
    expect(service.admit(TG_GROUP, "grants.list", { sessionKey: TG_DM_KEY })).toEqual({ ok: false, kind: "forbidden", text: T.grants.ownerDmOnly });
    expect(service.admit(TG_GROUP, "bypass.get", { sessionKey: TG_DM_KEY })).toEqual({ ok: false, kind: "forbidden", text: T.bypass.ownerDmOnly });
    expect(service.admit(TG_GROUP, "structure", { sessionKey: TG_DM_KEY })).toEqual({ ok: false, kind: "forbidden", text: T.structure.ownerDmOnly });
    expect(service.admit(TG_GROUP, "project.create", { bindingKey: "telegram:dm:1" })).toEqual({ ok: false, kind: "forbidden", text: T.project.ownerDmOnly });
    expect(service.admit(RPC, "bypass.on", { sessionKey: TG_DM_KEY })).toEqual({ ok: false, kind: "forbidden", text: T.bypass.cliOnly });
  });

  it("S-A3 허용되는 호출자 + 기능 없음 → unavailable", () => {
    const { service } = bare();
    expect(service.admit(TG_OWNER, "grants.list", { sessionKey: TG_DM_KEY })).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.grants });
    expect(service.admit(RPC, "bypass.on", { sessionKey: CLI_KEY })).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.bypass });
    expect(service.admit(RPC, "structure", { sessionKey: CLI_KEY })).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.structure });
    expect(service.admit(TG_OWNER, "project.create", { bindingKey: "telegram:dm:1" })).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.project });
  });

  it("S-A4 허용 + 기능 있음 → undefined", () => {
    const { service } = full();
    expect(service.admit(TG_OWNER, "grants.list", { sessionKey: TG_DM_KEY })).toBeUndefined();
    expect(service.admit(RPC, "bypass.on", { sessionKey: CLI_KEY })).toBeUndefined();
    expect(service.admit(TG_OWNER, "project.create", { bindingKey: "telegram:dm:1" })).toBeUndefined();
    expect(service.admit(TG_OWNER, "skills.list", { sessionKey: TG_DM_KEY })).toBeUndefined();
  });
});

describe("하위 명령 메서드의 순서 (T-121 D4)", () => {
  it("S-M1 모든 하위 명령 메서드(skills 포함)는 거부되는 호출자에게 기능이 없어도 거부를 돌려준다", async () => {
    const { service } = bare();
    const refused = [
      service.listGrants(TG_GROUP, TG_DM_KEY),
      service.revokeGrant(TG_GROUP, TG_DM_KEY, 1),
      service.getBypass(TG_GROUP, TG_DM_KEY),
      service.setBypass(TG_GROUP, TG_DM_KEY, true),
      service.setBypass(TG_GROUP, TG_DM_KEY, false),
      service.structure(TG_GROUP, TG_DM_KEY, { kind: "show" }),
      service.listProjects(TG_GROUP, "telegram:dm:1"),
      service.useProject(TG_GROUP, "telegram:dm:1", "alpha"),
      service.createProject(TG_GROUP, "telegram:dm:1", { name: "zz" }),
      await service.deleteProject(TG_GROUP, "telegram:dm:1", "alpha"),
      await service.listSkills(TG_GROUP, TG_DM_KEY),
      await service.showSkill(TG_GROUP, TG_DM_KEY, "x"),
      await service.approveSkill(TG_GROUP, TG_DM_KEY, "x"),
      await service.switchSkill(TG_GROUP, TG_DM_KEY, "x", false),
    ];
    expect(refused.map((r) => (r.ok ? "ok" : r.kind))).toEqual(Array(refused.length).fill("forbidden"));
  });

  it("S-M1 기능이 있어도 거부되면 하위 서비스(저장소·관리자) 호출 0회", async () => {
    const builtin = builtinFake();
    const f = full({ builtinSkills: builtin.fake });
    const spies = [builtin.setEnabled, vi.spyOn(f.grants, "revoke"), vi.spyOn(f.grants, "list"), vi.spyOn(f.bypass, "set"), vi.spyOn(f.bypass, "isOn")];
    const s = f.service;
    s.listGrants(TG_GROUP, TG_DM_KEY);
    s.revokeGrant(TG_GROUP, TG_DM_KEY, 1);
    s.getBypass(TG_GROUP, TG_DM_KEY);
    s.setBypass(TG_GROUP, TG_DM_KEY, true);
    s.structure(TG_GROUP, TG_DM_KEY, { kind: "apply" });
    s.listProjects(TG_GROUP, "telegram:dm:1");
    s.useProject(TG_GROUP, "telegram:dm:1", "alpha");
    s.createProject(TG_GROUP, "telegram:dm:1", { name: "zz" });
    await s.deleteProject(TG_GROUP, "telegram:dm:1", "beta");
    await s.listSkills(TG_GROUP, TG_DM_KEY);
    s.showSkill(TG_GROUP, TG_DM_KEY, "x");
    s.approveSkill(TG_GROUP, TG_DM_KEY, "x");
    await s.switchSkill(TG_GROUP, TG_DM_KEY, "weather", false);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(f.structure.calls).toEqual([]);
    expect(f.project.calls).toEqual([]);
    expect(f.skills.calls).toEqual([]);
  });
});

describe("answerUnparsed (T-121 D3) — 거부 → unavailable → usage", () => {
  const WORDS: OwnerCommandWord[] = ["grants", "bypass", "structure", "project", "skills"];

  it.each([
    ["grants", T.grants.ownerDmOnly],
    ["bypass", T.bypass.ownerDmOnly],
    ["structure", T.structure.ownerDmOnly],
    ["project", T.project.ownerDmOnly],
    ["skills", T.skills.ownerDmOnly],
  ] as const)("S-U1 %s — probe 가 거부되는 호출자에게는 거부 문장", (name, text) => {
    expect(full().service.answerUnparsed(TG_GROUP, name, TG_SCOPE)).toEqual({ ok: false, kind: "forbidden", text });
    expect(bare().service.answerUnparsed(TG_GROUP, name, TG_SCOPE)).toEqual({ ok: false, kind: "forbidden", text });
  });

  it("S-U1 gateway 연결도 probe 판정을 따른다 — structure 는 다른 채널 세션, skills 는 늘 거부", () => {
    const { service } = full();
    expect(service.answerUnparsed(RPC, "structure", { sessionKey: TG_DM_KEY, bindingKey: "cli:default" })).toEqual({
      ok: false,
      kind: "forbidden",
      text: T.structure.ownerSessionOnly,
    });
    expect(service.answerUnparsed(RPC, "skills", CLI_SCOPE)).toEqual({ ok: false, kind: "forbidden", text: T.skills.ownerDmOnly });
  });

  it.each(WORDS)("S-U2 %s — probe 허용 + 기능 없음 → unavailable", (name) => {
    expect(bare().service.answerUnparsed(TG_OWNER, name, TG_SCOPE)).toEqual({ ok: false, kind: "unavailable", text: T.unavailable[name] });
  });

  it.each([
    ["grants", T.grants.usage],
    ["bypass", T.bypass.usage],
    ["project", T.project.usage],
    ["skills", T.skills.usage],
    ["structure", "STRUCTURE-USAGE"],
  ] as const)("S-U3 %s — probe 허용 + 기능 있음 → invalid usage (structure 는 StructureReviewAdmin.usage())", (name, text) => {
    expect(full().service.answerUnparsed(TG_OWNER, name, TG_SCOPE)).toEqual({ ok: false, kind: "invalid", text });
  });
});

describe("dispatch (T-121 D1) — 파싱된 명령 → 서비스 메서드 한 곳", () => {
  /** 같은 상태의 서비스 두 벌: 하나는 dispatch, 하나는 메서드 직접 호출. */
  const pair = () => [full(), full()] as const;

  const cases: Array<[string, OwnerCommandRequest, (s: OwnerCommandService) => unknown]> = [
    ["grants list", { name: "grants", command: { kind: "list" } }, (s) => s.listGrants(RPC, CLI_KEY)],
    ["grants revoke 2", { name: "grants", command: { kind: "revoke", n: 2 } }, (s) => s.revokeGrant(RPC, CLI_KEY, 2)],
    ["bypass get", { name: "bypass", command: { kind: "get" } }, (s) => s.getBypass(RPC, CLI_KEY)],
    ["bypass on", { name: "bypass", command: { kind: "set", on: true } }, (s) => s.setBypass(RPC, CLI_KEY, true)],
    ["bypass off", { name: "bypass", command: { kind: "set", on: false } }, (s) => s.setBypass(RPC, CLI_KEY, false)],
    ["structure show", { name: "structure", command: { kind: "show" } }, (s) => s.structure(RPC, CLI_KEY, { kind: "show" })],
    [
      "structure apply 1,3",
      { name: "structure", command: { kind: "apply", numbers: [1, 3] } },
      (s) => s.structure(RPC, CLI_KEY, { kind: "apply", numbers: [1, 3] }),
    ],
    ["project use", { name: "project", command: { kind: "use", name: "beta" } }, (s) => s.useProject(RPC, "cli:default", "beta")],
    ["project delete", { name: "project", command: { kind: "delete", name: "beta", confirmed: true } }, (s) => s.deleteProject(RPC, "cli:default", "beta", { confirmed: true })],
  ];

  it.each(cases)("S-D1 %s 는 대응 메서드를 직접 부른 것과 같은 결과·같은 부수효과(1회)", async (_label, request, direct) => {
    const [viaDispatch, viaMethod] = pair();
    const spies = (f: ReturnType<typeof full>) => [
      vi.spyOn(f.grants, "revoke"),
      vi.spyOn(f.bypass, "set"),
      vi.spyOn(f.structure, "show"),
      vi.spyOn(f.structure, "apply"),
      vi.spyOn(f.project.projects, "setBinding"),
      vi.spyOn(f.project.projects, "deleteProject"),
    ];
    const a = spies(viaDispatch);
    const b = spies(viaMethod);
    const dispatched = await viaDispatch.service.dispatch(RPC, request, CLI_SCOPE);
    const called = await direct(viaMethod.service);
    expect(dispatched).toEqual(called);
    expect(dispatched.ok).toBe(true);
    expect(a.map((spy) => spy.mock.calls)).toEqual(b.map((spy) => spy.mock.calls));
    expect(a.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBeLessThanOrEqual(1);
    expect(viaDispatch.events()).toEqual(viaMethod.events());
    expect([...viaDispatch.bypass.on]).toEqual([...viaMethod.bypass.on]);
    expect(viaDispatch.grants.revoked).toEqual(viaMethod.grants.revoked);
  });

  it("S-D1 project list·new 도 각각 listProjects·createProject 로 간다", async () => {
    const [viaDispatch, viaMethod] = pair();
    expect(await viaDispatch.service.dispatch(RPC, { name: "project", command: { kind: "list" } }, CLI_SCOPE)).toEqual(
      viaMethod.service.listProjects(RPC, "cli:default"),
    );
    expect(await viaDispatch.service.dispatch(RPC, { name: "project", command: { kind: "new", name: "gamma" } }, CLI_SCOPE)).toEqual(
      viaMethod.service.createProject(RPC, "cli:default", { name: "gamma" }),
    );
    expect(viaDispatch.project.calls).toEqual(viaMethod.project.calls);
  });

  it("S-D2 project delete 를 dispatch 하면 Promise 가 결과로 풀리고, 쓰는 중인 프로젝트 삭제는 같은 실패 문장", async () => {
    const [viaDispatch, viaMethod] = pair();
    viaDispatch.project.bindings["cli:default"] = "alpha";
    viaMethod.project.bindings["cli:default"] = "alpha";
    const pending = viaDispatch.service.dispatch(RPC, { name: "project", command: { kind: "delete", name: "alpha" } }, CLI_SCOPE);
    expect(pending).toBeInstanceOf(Promise);
    const result = await pending;
    expect(result).toEqual(await viaMethod.service.deleteProject(RPC, "cli:default", "alpha"));
    expect(result).toMatchObject({ ok: false, kind: "invalid" });
    expect(!result.ok && result.text).toContain(T.project.switchFirstHint);
    expect(viaDispatch.project.calls).toEqual([]);
  });

  it("PM-13 dispatch 로 보낸 grants list·revoke 가 메서드 직접 호출과 같은 결과를 낸다", async () => {
    const [viaDispatch, viaMethod] = pair();
    const revokedA = await viaDispatch.service.dispatch(RPC, { name: "grants", command: { kind: "revoke", n: 1 } }, CLI_SCOPE);
    expect(revokedA).toEqual(viaMethod.service.revokeGrant(RPC, CLI_KEY, 1));
    const listedA = await viaDispatch.service.dispatch(RPC, { name: "grants", command: { kind: "list" } }, CLI_SCOPE);
    const listedB = viaMethod.service.listGrants(RPC, CLI_KEY);
    expect(listedA).toEqual(listedB);
    // 철회는 즉시 반영된다 — 다음 목록에 그 항목이 없다.
    expect(listedB.ok && listedB.grants.map((g) => g.n)).toEqual([2]);
  });

  it("PM-13 grants 거부 판정이 admit·answerUnparsed·dispatch 에서 같다", async () => {
    const { service, grants } = full();
    const refused = { ok: false, kind: "forbidden", text: T.grants.ownerDmOnly };
    expect(service.admit(TG_GROUP, "grants.list", { sessionKey: TG_DM_KEY })).toEqual(refused);
    expect(service.admit(TG_GROUP, "grants.revoke", { sessionKey: TG_DM_KEY })).toEqual(refused);
    expect(service.answerUnparsed(TG_GROUP, "grants", TG_SCOPE)).toEqual(refused);
    expect(await service.dispatch(TG_GROUP, { name: "grants", command: { kind: "list" } }, TG_SCOPE)).toEqual(refused);
    expect(await service.dispatch(TG_GROUP, { name: "grants", command: { kind: "revoke", n: 1 } }, TG_SCOPE)).toEqual(refused);
    expect(grants.revoked).toEqual([]);
  });

  it("PM-14 예약 실행·그룹 세션에서 dispatch 로 bypass on 을 보내면 거부되고 상태가 바뀌지 않는다", async () => {
    const { service, bypass } = full();
    const set = vi.spyOn(bypass, "set");
    const on: OwnerCommandRequest = { name: "bypass", command: { kind: "set", on: true } };
    const cron = await service.dispatch(RPC, on, { sessionKey: "project:alpha:cron:job-1", bindingKey: "cli:default" });
    expect(cron).toEqual({ ok: false, kind: "forbidden", text: T.bypass.ownerOnly });
    const group = await service.dispatch(TG_GROUP, on, { sessionKey: "project:alpha:telegram:group:1", bindingKey: "telegram:group:1" });
    expect(group).toEqual({ ok: false, kind: "forbidden", text: T.bypass.ownerDmOnly });
    expect(set).not.toHaveBeenCalled();
    expect(bypass.on.size).toBe(0);
    // 켜지는 세션(소유자 DM)에서는 setBypass 가 1회 불린다.
    expect(await service.dispatch(TG_OWNER, on, TG_SCOPE)).toMatchObject({ ok: true, on: true });
    expect(set).toHaveBeenCalledTimes(1);
    expect(bypass.on.has(TG_DM_KEY)).toBe(true);
  });

  it("PM-14 bypass 를 켤 수 없는 세션은 기능이 꺼져 있어도 unavailable 이 아니라 거부를 받는다", async () => {
    const { service } = bare();
    const cronKey = "project:alpha:cron:job-1";
    const refused = { ok: false, kind: "forbidden", text: T.bypass.ownerOnly };
    expect(service.setBypass(RPC, cronKey, true)).toEqual(refused);
    expect(service.admit(RPC, "bypass.on", { sessionKey: cronKey })).toEqual(refused);
    expect(
      await service.dispatch(RPC, { name: "bypass", command: { kind: "set", on: true } }, { sessionKey: cronKey, bindingKey: "cli:default" }),
    ).toEqual(refused);
    expect(service.setBypass(TG_GROUP, "project:alpha:telegram:group:1", true)).toEqual({
      ok: false,
      kind: "forbidden",
      text: T.bypass.ownerDmOnly,
    });
  });
});

describe("createProject 시드 — 설명은 그대로, 없으면 지어내지 않는다 (T-162)", () => {
  function capturing(locale: "ko" | "en" = "ko") {
    const project = projectsFake(["alpha"]);
    const create = vi.spyOn(project.projects, "createProject");
    const { service } = build({ locale, projects: project.projects, projectKickoff: (name) => `KICKOFF ${name}` });
    return { service, create, bindings: project.bindings };
  }

  it("T2·T3 설명 없이 만들면 purpose 는 비고 말투만 기본값이다 (ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      const { service, create } = capturing(locale);
      expect(service.createProject(RPC, "cli:default", { name: "beta" })).toMatchObject({ ok: true, current: "beta" });
      expect(create.mock.calls[0]![0]).toEqual({ name: "beta", tone: defaultTone(locale), purpose: undefined });
    }
  });

  it("공백만 있는 값은 빈 값과 같다", () => {
    const { service, create } = capturing();
    service.createProject(RPC, "cli:default", { name: "beta", tone: "  ", purpose: "   " });
    expect(create.mock.calls[0]![0]).toEqual({ name: "beta", tone: defaultTone("ko"), purpose: undefined });
  });

  it("T1 설명과 말투는 쓴 그대로 넘어간다", () => {
    const { service, create } = capturing();
    service.createProject(RPC, "cli:default", { name: "beta", tone: "격식체", purpose: "  웹  크롤링 " });
    expect(create.mock.calls[0]![0]).toEqual({ name: "beta", tone: "격식체", purpose: "웹  크롤링" });
  });

  it("dispatch 의 /project new 설명은 purpose 로 간다", async () => {
    const { service, create } = capturing();
    await service.dispatch(
      RPC,
      { name: "project", command: { kind: "new", name: "beta", description: "주식 메모" } },
      { sessionKey: "s", bindingKey: "cli:default" },
    );
    expect(create.mock.calls[0]![0]).toMatchObject({ name: "beta", purpose: "주식 메모" });
  });

  it("T8 만들기 결과에 이 프로젝트 이름의 kickoff 가 실린다", () => {
    const { service } = capturing();
    expect(service.createProject(RPC, "cli:default", { name: "beta" })).toMatchObject({ ok: true, kickoff: "KICKOFF beta" });
  });

  it("T9 만들기가 실패하면 kickoff 가 없고 바인딩도 그대로다", () => {
    const { service, bindings } = capturing();
    bindings["cli:default"] = "alpha";
    const result = service.createProject(RPC, "cli:default", { name: "alpha" });
    expect(result.ok).toBe(false);
    expect("kickoff" in result).toBe(false);
    expect(bindings["cli:default"]).toBe("alpha");
  });

  it("T6 이전 바인딩이 있으면 결과에 previous, 문구에 돌아가는 명령", () => {
    const { service, bindings } = capturing();
    bindings["cli:default"] = "alpha";
    const result = service.createProject(RPC, "cli:default", { name: "beta" });
    expect(result).toMatchObject({ ok: true, current: "beta", previous: "alpha" });
    expect(result.ok && result.text).toBe(T.project.created("beta", "alpha"));
    expect(result.ok && result.text).toContain("/project use alpha");
    expect(bindings["cli:default"]).toBe("beta");
  });

  it("T7 첫 프로젝트면 previous 가 없고 돌아가는 문장이 빠진다", () => {
    const { service } = capturing();
    const result = service.createProject(RPC, "cli:default", { name: "beta" });
    expect(result.ok && "previous" in result).toBe(false);
    expect(result.ok && result.text).not.toContain("/project use");
    expect(result.ok && result.text).not.toContain("돌아가려면");
  });

  it("T10·T11 전환 문구는 떠난 프로젝트를 말하고, 이전이 없거나 같으면 그 문장을 뺀다", () => {
    const { projects, bindings } = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects });
    expect(service.useProject(TG_OWNER, "telegram:dm:1", "beta")).toMatchObject({ text: T.project.switched("beta", undefined) });
    expect(service.useProject(TG_OWNER, "telegram:dm:1", "alpha")).toMatchObject({ text: T.project.switched("alpha", "beta") });
    expect(T.project.switched("alpha", "beta")).toContain("beta 대화는 그대로 남아 있어요");
    expect(service.useProject(TG_OWNER, "telegram:dm:1", "alpha")).toMatchObject({ text: T.project.switched("alpha", undefined) });
    expect(bindings["telegram:dm:1"]).toBe("alpha");
  });

  it("WM-01 설명 없이 만든 프로젝트의 Identity 는 비어 있고 하는 일을 지어내지 않는다 — 말투만 기본값", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "sponge-owner-seed-"));
    try {
      const store = new ProjectStore({ dataDir });
      const { service } = build({ projects: store, projectKickoff: (name) => `KICKOFF ${name}` });
      expect(service.createProject(RPC, "cli:default", { name: "seed_empty" }).ok).toBe(true);
      const md = readFileSync(path.join(store.projectDir("seed_empty"), "PROJECT.md"), "utf-8");
      expect(md).not.toContain("personal assistant");
      expect(md).not.toContain("일상적인 개인 비서");
      expect(md).not.toContain("KICKOFF");
      expect(md).toContain(`Tone: ${defaultTone("ko")}`);
      // 마지막 제목 아래가 비어 있다(sponge 공통 지시가 들어가지 않는다).
      const lastHeading = REQUIRED_PROJECT_MD_HEADINGS[REQUIRED_PROJECT_MD_HEADINGS.length - 1]!;
      expect(md.trimEnd().endsWith(lastHeading)).toBe(true);
      const manifest = JSON.parse(readFileSync(dataLayout(dataDir).projectState("seed_empty").manifestFile, "utf-8")) as {
        agent?: { tone?: string; autonomy?: string };
      };
      // The tone lives in PROJECT.md only — the manifest no longer keeps a copy nothing reads (T-553 L4).
      expect(manifest.agent).not.toHaveProperty("tone");
      expect(manifest.agent).not.toHaveProperty("autonomy");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("거부 로그 건수 (T-121 §4 위험 3)", () => {
  const count = (events: string[], name: string) => events.filter((e) => e === name).length;

  it("S-L1 거부된 setBypass 1회당 bypass.rejected 1건 — 직접·dispatch 각각", async () => {
    const direct = full();
    direct.service.setBypass(TG_GROUP, TG_DM_KEY, true);
    expect(count(direct.events(), "bypass.rejected")).toBe(1);
    const viaDispatch = full();
    await viaDispatch.service.dispatch(TG_GROUP, { name: "bypass", command: { kind: "set", on: true } }, TG_SCOPE);
    expect(count(viaDispatch.events(), "bypass.rejected")).toBe(1);
    const rpc = full();
    await rpc.service.dispatch(RPC, { name: "bypass", command: { kind: "set", on: true } }, { sessionKey: TG_DM_KEY, bindingKey: "cli:default" });
    expect(count(rpc.events(), "bypass.rejected")).toBe(1);
  });

  it("S-L2 거부된 structure 1회당 structure.rejected 1건 — 직접·dispatch 각각", async () => {
    const direct = full();
    direct.service.structure(RPC, TG_DM_KEY, { kind: "show" });
    expect(count(direct.events(), "structure.rejected")).toBe(1);
    const viaDispatch = full();
    await viaDispatch.service.dispatch(RPC, { name: "structure", command: { kind: "show" } }, { sessionKey: TG_DM_KEY, bindingKey: "cli:default" });
    expect(count(viaDispatch.events(), "structure.rejected")).toBe(1);
  });

  it("S-L3 허용됐지만 기능이 없으면 거부 로그 0건", () => {
    const { service, events } = bare();
    expect(service.setBypass(RPC, CLI_KEY, true)).toMatchObject({ kind: "unavailable" });
    expect(service.structure(RPC, CLI_KEY, { kind: "show" })).toMatchObject({ kind: "unavailable" });
    expect(count(events(), "bypass.rejected")).toBe(0);
    expect(count(events(), "structure.rejected")).toBe(0);
  });

  it("S-L4 거부되는 호출자의 bypass·structure 파싱 실패는 거부 로그를 늘리지 않는다 (변경 전 probe 판정과 같이 0건)", () => {
    const { service, events } = full();
    service.answerUnparsed(TG_GROUP, "bypass", TG_SCOPE);
    service.answerUnparsed(TG_GROUP, "structure", TG_SCOPE);
    service.answerUnparsed(RPC, "structure", { sessionKey: TG_DM_KEY, bindingKey: "cli:default" });
    expect(count(events(), "bypass.rejected")).toBe(0);
    expect(count(events(), "structure.rejected")).toBe(0);
  });
});

// ── T-211 세션 대상 명령의 입구 정규화 ─────────────────────────────────────────
// 실행기는 세션 사실을 정규 키로만 기록한다 — 대역도 정규 키 Map 이다. 저장소는 실제 구현을 쓴다.
describe("T-211 소유자 명령 — 비정규 키는 입구에서 정규 키가 되고, 판정과 적용이 같은 키다", () => {
  const CANON_CLI = "project:daily:cli:main";
  const RAW_CLI = "PROJECT:Daily:CLI:main";
  const CANON_TG = "project:daily:telegram:group:1";
  const RAW_TG = "PROJECT:Daily:Telegram:group:1";
  const CANON_CRON = "project:daily:cron:x";
  const RAW_CRON = "PROJECT:Daily:Cron:x";

  function setup() {
    const recorded = new Map<StoreSessionKey, { channel: ChannelType; trust: SessionTrust }>([
      [normalizeStoreSessionKey(CANON_CLI), { channel: "cli", trust: OWNER }],
      [normalizeStoreSessionKey(CANON_TG), { channel: "telegram", trust: THIRD }],
      [normalizeStoreSessionKey(CANON_CRON), { channel: "cli", trust: DEFERRED }],
    ]);
    const bypass = new SessionBypassStore();
    const { service } = build({
      bypass,
      getSessionChannelType: (key) => recorded.get(key)?.channel,
      getSessionTrust: (key) => recorded.get(key)?.trust,
    });
    return { service, bypass };
  }

  it("B1 비정규 표기 CLI 키로 켠 bypass 는 정규 키에 켜지고, 두 표기 모두 on 으로 읽힌다", () => {
    const { service, bypass } = setup();
    expect(service.setBypass(RPC, RAW_CLI, true)).toMatchObject({ ok: true, on: true });
    expect(bypass.isOn(normalizeStoreSessionKey(CANON_CLI))).toBe(true);
    expect(service.getBypass(RPC, CANON_CLI)).toMatchObject({ ok: true, on: true });
    expect(service.getBypass(RPC, RAW_CLI)).toMatchObject({ ok: true, on: true });
  });

  it("B2 PM-14 비정규 표기 Telegram 키로 bypass on — 정규 표기와 같은 거부", () => {
    const { service, bypass } = setup();
    const canonical = service.setBypass(RPC, CANON_TG, true);
    const raw = service.setBypass(RPC, RAW_TG, true);
    expect(canonical.ok).toBe(false);
    expect(raw).toEqual(canonical);
    expect(bypass.isOn(normalizeStoreSessionKey(CANON_TG))).toBe(false);
  });

  it("B3 PM-14 비정규 표기 cron 키로 bypass on — 거부", () => {
    const { service, bypass } = setup();
    const canonical = service.setBypass(RPC, CANON_CRON, true);
    const raw = service.setBypass(RPC, RAW_CRON, true);
    expect(canonical.ok).toBe(false);
    expect(raw).toEqual(canonical);
    expect(bypass.isOn(normalizeStoreSessionKey(CANON_CRON))).toBe(false);
  });

  it("B4 PM-14 비정규 키로 켠 bypass 는 다른 세션에 번지지 않는다", () => {
    const { service, bypass } = setup();
    service.setBypass(RPC, RAW_CLI, true);
    expect(bypass.isOn(normalizeStoreSessionKey("project:daily:cli:other"))).toBe(false);
    expect(bypass.isOn(normalizeStoreSessionKey("project:alpha:cli:main"))).toBe(false);
  });

  it("G1 비정규 키로 grants.list·revoke 하면 정규 키에 기록된 세션 승인이 보이고 철회된다", () => {
    // 세션 범위 승인만 본다 — 매니페스트는 없다.
    const noManifests = {
      loadManifest: () => ({ ok: false as const, reason: "missing" as const }),
      updateManifest: () => {
        throw new Error("not used");
      },
    };
    const grants = new PathGrantStore({ notApplied: () => [], manifests: noManifests });
    grants.add(normalizeStoreSessionKey(CANON_CLI), [{ path: "/Users/me/work", mode: "write" }], "session", "cli");
    const { service } = build({
      grants,
      getSessionChannelType: (key) => (key === normalizeStoreSessionKey(CANON_CLI) ? "cli" : undefined),
      getSessionTrust: (key) => (key === normalizeStoreSessionKey(CANON_CLI) ? OWNER : undefined),
    });
    const listed = service.listGrants(RPC, RAW_CLI);
    expect(listed.ok && listed.grants.map((g) => g.path)).toEqual(["/Users/me/work"]);
    expect(service.revokeGrant(RPC, RAW_CLI, 1)).toMatchObject({ ok: true });
    expect(grants.list(normalizeStoreSessionKey(CANON_CLI))).toEqual([]);
  });
});

describe("T-422 CLI 창마다 프로젝트 — 창 키는 살아 있는 연결로 읽고, 삭제는 연결된 모든 창의 프로젝트를 거부한다", () => {
  const WIN_A = "cli:w-a";
  const WIN_B = "cli:w-b";

  /** 창 키 → 그 창이 연 프로젝트. 키 없는 옛 창은 `extraOpen` 에만 있다. */
  function windows(open: Record<string, string>, extraOpen: string[] = []) {
    return {
      projectOf: (key: string) => open[key],
      openProjects: () => new Set([...Object.values(open), ...extraOpen]),
    };
  }

  it("C9 자기 창 프로젝트 삭제는 기존 사유 그대로 거부된다", async () => {
    const { projects, calls } = projectsFake(["p", "q"]);
    const { service } = build({ projects, cliWindows: windows({ [WIN_A]: "p" }) });
    const refused = await service.deleteProject(RPC, WIN_A, "p");
    expect(refused).toEqual({
      ok: false,
      kind: "invalid",
      text: T.project.failed(T.project.reasons.inUse("p"), T.project.switchFirstHint),
      reason: "cannot delete the project this channel is using: p — switch to another project first",
    });
    expect(calls).toEqual([]);
  });

  it("C10 다른 창이 연 프로젝트는 새 사유로 거부되고 거부 로그가 1건 남는다", async () => {
    const { projects, calls } = projectsFake(["p", "q"]);
    const { service, events } = build({ projects, cliWindows: windows({ [WIN_A]: "p", [WIN_B]: "q" }) });
    const refused = await service.deleteProject(RPC, WIN_B, "p");
    expect(refused).toMatchObject({ ok: false, kind: "invalid" });
    const text = !refused.ok ? refused.text : "";
    expect(text).toBe(T.project.failed(T.project.reasons.openElsewhere("p"), ""));
    expect(!refused.ok && refused.reason).toContain("cannot delete a project another CLI window has open: p");
    expect(text).not.toContain(T.project.reasons.inUse("p"));
    expect(calls).toEqual([]);
    expect(events()).toEqual(["gateway.project.delete_refused"]);
  });

  it("C11 아무 창도 열지 않은 프로젝트는 지워진다", async () => {
    const { projects, calls } = projectsFake(["p", "r"]);
    const { service } = build({ projects, cliWindows: windows({ [WIN_A]: "p" }) });
    expect(await service.deleteProject(RPC, WIN_A, "r", { confirmed: true })).toMatchObject({ ok: true, deleted: "r" });
    expect(calls).toEqual(["deleteProject:r"]);
  });

  it("C12·C13 표의 ● 와 deletable 이 요청한 창 기준이고 삭제 판정과 같다", () => {
    const { projects, bindings } = projectsFake(["p", "q", "r"]);
    bindings["cli:default"] = "q";
    const { service } = build({ projects, cliWindows: windows({ [WIN_A]: "p", [WIN_B]: "q" }) });
    const listed = service.listProjects(RPC, WIN_A);
    if (!listed.ok) throw new Error("list failed");
    expect(listed.current).toBe("p");
    const rows = Object.fromEntries(listed.summaries.map((row) => [row.name, row]));
    expect(rows["p"]).toMatchObject({ current: true, deletable: false });
    expect(rows["q"]).toMatchObject({ current: false, deletable: false });
    expect(rows["r"]).toMatchObject({ current: false, deletable: true });
  });

  it("C14 창 키를 연결에서 못 찾으면 cli:default 를 따른다", () => {
    const { projects, bindings } = projectsFake(["p", "q"]);
    bindings["cli:default"] = "q";
    const { service } = build({ projects, cliWindows: windows({}) });
    const listed = service.listProjects(RPC, "cli:w-z");
    expect(listed.ok && listed.current).toBe("q");
  });

  it("C15 창 키의 전환·생성은 cli:default 를 바꾸고 '이전' 은 창의 프로젝트다 — 창 키는 등록에 남지 않는다", () => {
    const { projects, bindings } = projectsFake(["p", "q", "r"]);
    bindings["cli:default"] = "q";
    const { service } = build({ projects, cliWindows: windows({ [WIN_A]: "p" }) });
    expect(service.useProject(RPC, WIN_A, "r")).toEqual({ ok: true, current: "r", text: T.project.switched("r", "p") });
    expect(bindings).toEqual({ "cli:default": "r" });
    const created = service.createProject(RPC, WIN_A, { name: "s" });
    expect(created).toMatchObject({ ok: true, current: "s", previous: "p", text: T.project.created("s", "p") });
    expect(bindings).toEqual({ "cli:default": "s" });
  });

  it("C16 Telegram 키는 등록 연결 그대로 — 다만 CLI 창이 연 프로젝트는 Telegram 에서도 지울 수 없다", async () => {
    const { projects, bindings, calls } = projectsFake(["p", "q", "r"]);
    bindings["telegram:dm:1"] = "q";
    const { service } = build({ projects, cliWindows: windows({}, ["p"]) });
    const listed = service.listProjects(TG_OWNER, "telegram:dm:1");
    expect(listed.ok && listed.current).toBe("q");
    expect(service.useProject(TG_OWNER, "telegram:dm:1", "r")).toMatchObject({ ok: true, text: T.project.switched("r", "q") });
    expect(bindings["telegram:dm:1"]).toBe("r");
    const refused = await service.deleteProject(TG_OWNER, "telegram:dm:1", "p");
    expect(!refused.ok && refused.text).toContain(T.project.reasons.openElsewhere("p"));
    expect(!refused.ok && refused.reason).toContain("cannot delete a project another CLI window has open: p");
    expect(calls).not.toContain("deleteProject:p");
  });

  it("C16 창 정보 없이 조립하면 지금 동작 그대로 — 창 키도 cli:default 로 읽고 쓴다", async () => {
    const { projects, bindings } = projectsFake(["p", "q"]);
    bindings["cli:default"] = "p";
    const { service } = build({ projects });
    const listed = service.listProjects(RPC, WIN_A);
    expect(listed.ok && listed.current).toBe("p");
    expect(await service.deleteProject(RPC, WIN_A, "q", { confirmed: true })).toMatchObject({ ok: true });
  });
});

describe("T-2058 확인하지 않은 삭제 요청은 아무것도 지우지 않는다", () => {
  const KEY = "telegram:dm:1";
  const REASON = "project deletion was not confirmed: r";

  /** 이 대화는 a, 다른 CLI 창은 b 를 열었고 r 은 아무도 쓰지 않는다. */
  function setup(over: Partial<Parameters<typeof build>[0]> = {}) {
    const fake = projectsFake(["a", "b", "r"]);
    fake.bindings[KEY] = "a";
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: true }));
    const cliWindows = { projectOf: () => undefined, openProjects: () => new Set(["b"]) };
    return { ...build({ projects: fake.projects, removeProject, cliWindows, ...over }), removeProject };
  }

  it.each([["옵션 없음", undefined], ["빈 옵션", {}], ["false", { confirmed: false }]] as const)(
    "S-1 %s — 지울 수 있는 프로젝트도 거절하고 거부 로그 1건만 남긴다",
    async (_label, options) => {
      const { service, events, removeProject } = setup();
      const result = await service.deleteProject(TG_OWNER, KEY, "r", options);
      expect(result).toMatchObject({ ok: false, kind: "invalid", text: T.project.failed(T.project.reasons.unconfirmed("r"), "") });
      expect(!result.ok && result.reason?.startsWith(REASON)).toBe(true);
      expect(removeProject).not.toHaveBeenCalled();
      expect(events()).toEqual(["gateway.project.delete_refused"]);
    },
  );

  it("S-2 dispatch 는 명령의 confirmed 를 그대로 넘긴다", async () => {
    const scope = { sessionKey: TG_DM_KEY, bindingKey: KEY };
    const { service, removeProject } = setup();
    const unconfirmed = await service.dispatch(TG_OWNER, { name: "project", command: { kind: "delete", name: "r" } }, scope);
    expect(unconfirmed).toEqual(await service.deleteProject(TG_OWNER, KEY, "r"));
    expect(unconfirmed.ok).toBe(false);
    expect(removeProject).not.toHaveBeenCalled();
    expect((await service.dispatch(TG_OWNER, { name: "project", command: { kind: "delete", name: "r", confirmed: true } }, scope)).ok).toBe(true);
    expect(removeProject).toHaveBeenCalledExactlyOnceWith("r");
  });

  it("S-3·S-4 없는 이름·쓰는 중·다른 창은 확인 여부와 무관하게 지금의 이유로 거절된다", async () => {
    const { service, removeProject } = setup();
    for (const [name, text] of [
      ["ghost", T.project.failed(T.project.reasons.notFound("ghost"), "")],
      ["a", T.project.failed(T.project.reasons.inUse("a"), T.project.switchFirstHint)],
      ["b", T.project.failed(T.project.reasons.openElsewhere("b"), "")],
    ] as const) {
      const unconfirmed = await service.deleteProject(TG_OWNER, KEY, name);
      expect(unconfirmed).toMatchObject({ ok: false, text });
      expect(await service.deleteProject(TG_OWNER, KEY, name, { confirmed: true })).toEqual(unconfirmed);
    }
    expect(removeProject).not.toHaveBeenCalled();
  });

  it("S-5 권한 없음·기능 없음·목록을 못 읽음은 확인보다 먼저 답한다", async () => {
    expect(await setup().service.deleteProject(TG_GROUP, KEY, "r")).toMatchObject({ ok: false, kind: "forbidden" });
    expect(await build({}).service.deleteProject(TG_OWNER, KEY, "r")).toMatchObject({ ok: false, kind: "unavailable" });
    const unreadable = projectsFake(["r"]).projects;
    unreadable.listProjectNames = () => ({ ok: false }) as never;
    const { service } = setup({ projects: unreadable });
    const result = await service.deleteProject(TG_OWNER, KEY, "r");
    expect(result).toEqual(await service.deleteProject(TG_OWNER, KEY, "r", { confirmed: true }));
    expect(!result.ok && result.text).not.toContain(T.project.reasons.unconfirmed("r"));
  });

  it("S-6 실행 중인 프로젝트 — 확인 없이는 삭제를 시도하지 않고, 확인하면 지금의 실행 중 이유다", async () => {
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: false, kind: "refused", busy: "run", reason: "busy" }));
    const { service } = setup({ removeProject });
    expect(await service.deleteProject(TG_OWNER, KEY, "r")).toMatchObject({ text: T.project.failed(T.project.reasons.unconfirmed("r"), "") });
    expect(removeProject).not.toHaveBeenCalled();
    expect(await service.deleteProject(TG_OWNER, KEY, "r", { confirmed: true })).toMatchObject({ text: T.project.failed(T.project.reasons.busyRun("r"), "") });
  });

  it("S-7 문장은 설정 언어를 따르고 reason 은 두 언어에서 같은 영어다", async () => {
    const ko = await setup().service.deleteProject(TG_OWNER, KEY, "r");
    const en = await setup({ locale: "en" }).service.deleteProject(TG_OWNER, KEY, "r");
    const EN = ownerCommandText("en");
    expect(!en.ok && en.text).toBe(EN.project.failed(EN.project.reasons.unconfirmed("r"), ""));
    expect(!en.ok && en.text).not.toMatch(/[가-힣]/);
    expect(!ko.ok && ko.reason).toBe(!en.ok && en.reason);
  });
});

describe("T-425 /project 의 아는 실패 사유는 설정 언어로, 영어 사유는 reason·로그에", () => {
  const HANGUL = /[가-힣]/;
  const BOUND = "telegram:dm:1";
  const busyRemoval = (busy: "run" | "job" | undefined, reason: string) =>
    vi.fn<ProjectRemoval>(async () => ({ ok: false, kind: "refused", ...(busy ? { busy } : {}), reason }));

  for (const locale of ["ko", "en"] as const) {
    const L = ownerCommandText(locale);

    it(`S1·S2 (${locale}) 없는 프로젝트 — use·delete 모두 reasons.notFound, reason 은 영어`, async () => {
      const { projects } = projectsFake(["alpha"]);
      const { service } = build({ locale, projects });
      const used = service.useProject(TG_OWNER, BOUND, "zzz");
      expect(used).toEqual({
        ok: false,
        kind: "invalid",
        text: L.project.failed(L.project.reasons.notFound("zzz"), L.project.createHint("zzz")),
        reason: "project not found: zzz",
      });
      const deleted = await service.deleteProject(TG_OWNER, BOUND, "zzz");
      expect(deleted).toEqual({ ok: false, kind: "invalid", text: L.project.failed(L.project.reasons.notFound("zzz"), ""), reason: "project not found: zzz" });
      for (const r of [used, deleted]) {
        expect(!r.ok && r.text).not.toContain("project not found");
        if (locale === "en") expect(!r.ok && r.text).not.toMatch(HANGUL);
      }
    });

    it(`S3·S4·L1 (${locale}) 사용 중·다른 창 거부 — 현지화 문구, 로그·reason 은 영어`, async () => {
      const { projects, bindings } = projectsFake(["alpha", "beta"]);
      bindings[BOUND] = "alpha";
      const { service, logger } = build({ locale, projects, cliWindows: { projectOf: () => undefined, openProjects: () => new Set(["beta"]) } });
      const inUse = await service.deleteProject(TG_OWNER, BOUND, "alpha");
      expect(!inUse.ok && inUse.text).toBe(L.project.failed(L.project.reasons.inUse("alpha"), L.project.switchFirstHint));
      expect(!inUse.ok && inUse.reason).toBe("cannot delete the project this channel is using: alpha — switch to another project first");
      if (locale === "en") expect(((!inUse.ok && inUse.text) || "").match(/switch to another project first/g) ?? []).toHaveLength(1);
      const elsewhere = await service.deleteProject(TG_OWNER, BOUND, "beta");
      expect(!elsewhere.ok && elsewhere.text).toBe(L.project.failed(L.project.reasons.openElsewhere("beta"), ""));
      expect(!elsewhere.ok && elsewhere.reason).toMatch(/^cannot delete a project another CLI window has open: beta/);
      const refusals = logger.snapshot().filter((e) => e.event === "gateway.project.delete_refused");
      expect(refusals.map((e) => e["reason"])).toEqual([!inUse.ok && inUse.reason, !elsewhere.ok && elsewhere.reason]);
      for (const e of refusals) expect(String(e["reason"])).not.toMatch(HANGUL);
    });

    it(`S5·S6·L2 (${locale}) 실행·예약 작업 중 — busy 값으로 현지화, 로그·reason 은 removal 의 영어`, async () => {
      const cases = [
        ["run", L.project.reasons.busyRun("beta")],
        ["job", L.project.reasons.busyJob("beta")],
      ] as const;
      for (const [busy, words] of cases) {
        const { projects } = projectsFake(["alpha", "beta"]);
        const english = `project is busy (${busy}): beta — try again when it ends`;
        const { service, logger } = build({ locale, projects, removeProject: busyRemoval(busy, english) });
        const result = await service.deleteProject(TG_OWNER, BOUND, "beta", { confirmed: true });
        expect(result).toEqual({ ok: false, kind: "invalid", text: L.project.failed(words, ""), reason: english });
        expect(logger.snapshot().filter((e) => e.event === "gateway.project.delete_refused").map((e) => e["reason"])).toEqual([english]);
      }
    });
  }

  it("S7 busy 값 없는 refused 는 영어 사유를 그대로 인용한다", async () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects, removeProject: busyRemoval(undefined, "x reason") });
    expect(await service.deleteProject(TG_OWNER, BOUND, "beta", { confirmed: true })).toEqual({ ok: false, kind: "invalid", text: T.project.failed("x reason", ""), reason: "x reason" });
  });

  it("S8 이동 실패(failed)는 영어 사유를 그대로 인용하고 reason 에도 싣는다", async () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const failure = "archive folder already exists, try again: /a";
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: false, kind: "failed", reason: failure }));
    const { service } = build({ projects, removeProject });
    expect(await service.deleteProject(TG_OWNER, BOUND, "beta", { confirmed: true })).toEqual({ ok: false, kind: "invalid", text: T.project.failed(failure, ""), reason: failure });
  });

  it("S9 (T-440 SV1) 이유를 아는 생성 실패는 설정 언어 문구이고 reason 에 저장소 영어 사유", () => {
    const { projects, calls } = projectsFake(["alpha"]);
    const { service } = build({ projects });
    const result = service.createProject(TG_OWNER, BOUND, { name: "alpha" });
    expect(result).toEqual({
      ok: false,
      kind: "invalid",
      text: T.project.failed(T.project.reasons.exists("alpha"), ""),
      reason: "project already exists: alpha",
    });
    expect(!result.ok && result.text).not.toContain("already exists");
    expect(calls).toEqual(["createProject:alpha"]);
  });

  it("T-440 SV2 영어 설정이면 영어 문구, reason 은 같다", () => {
    const { projects } = projectsFake(["alpha"]);
    const service = new OwnerCommandService({ locale: "en", projects, removeProject: storeRemoval(projects) });
    const en = ownerCommandText("en");
    expect(service.createProject(TG_OWNER, BOUND, { name: "alpha" })).toEqual({
      ok: false,
      kind: "invalid",
      text: en.project.failed(en.project.reasons.exists("alpha"), ""),
      reason: "project already exists: alpha",
    });
  });

  it("T-440 SV3 이유를 모르는 생성 실패(refusal 없음)는 영어 사유를 그대로 인용한다", () => {
    const { projects } = projectsFake([]);
    const failing = { ...projects, createProject: () => ({ ok: false as const, reason: "registry parse error: x" }) };
    const { service } = build({ projects: failing });
    expect(service.createProject(TG_OWNER, BOUND, { name: "beta" })).toEqual({
      ok: false,
      kind: "invalid",
      text: T.project.failed("registry parse error: x", ""),
      reason: "registry parse error: x",
    });
  });
});

describe("T-429 표 행의 deleteRefusal — 삭제할 수 없는 이유가 deletable 과 함께 실린다", () => {
  const WIN_A = "cli:w-a";
  const WIN_B = "cli:w-b";
  function windows(open: Record<string, string>, extraOpen: string[] = []) {
    return {
      projectOf: (key: string) => open[key],
      openProjects: () => new Set([...Object.values(open), ...extraOpen]),
    };
  }

  it("S1~S3 지금 창의 것은 in-use, 다른 창의 것은 open-elsewhere, 나머지는 칸이 없다 — 모든 행에서 deletable 과 일치", () => {
    const { projects } = projectsFake(["p", "q", "r"]);
    const { service } = build({ projects, cliWindows: windows({ [WIN_A]: "p", [WIN_B]: "q" }) });
    const listed = service.listProjects(RPC, WIN_A);
    if (!listed.ok) throw new Error("list failed");
    const rows = Object.fromEntries(listed.summaries.map((row) => [row.name, row]));
    expect(rows["p"]).toMatchObject({ current: true, deletable: false, deleteRefusal: "in-use" });
    expect(rows["q"]).toMatchObject({ current: false, deletable: false, deleteRefusal: "open-elsewhere" });
    expect(rows["r"]).toMatchObject({ deletable: true });
    expect("deleteRefusal" in rows["r"]!).toBe(false);
    for (const row of listed.summaries) expect(row.deletable).toBe(row.deleteRefusal === undefined);
  });

  it("S4 Telegram 호출자에게도 CLI 창이 연 프로젝트는 open-elsewhere", () => {
    const { projects, bindings } = projectsFake(["p", "q"]);
    bindings["telegram:dm:1"] = "q";
    const { service } = build({ projects, cliWindows: windows({}, ["p"]) });
    const listed = service.listProjects(TG_OWNER, "telegram:dm:1");
    if (!listed.ok) throw new Error("list failed");
    const rows = Object.fromEntries(listed.summaries.map((row) => [row.name, row]));
    expect(rows["p"]).toMatchObject({ deletable: false, deleteRefusal: "open-elsewhere" });
    expect(rows["q"]).toMatchObject({ current: true, deletable: false, deleteRefusal: "in-use" });
  });
});

describe("빠른 시작 생성 createQuickStartProject (T-1565)", () => {
  /** 타입 검사만: 채널·RPC·에이전트 도구가 받는 계약에는 이 입구가 없다(실행하지 않는다). */
  function notOnTheSurfaceContract(admin: OwnerCommandAdmin): void {
    // @ts-expect-error createQuickStartProject 는 OwnerCommandAdmin 에 없다
    void admin.createQuickStartProject;
  }
  void notOnTheSurfaceContract;

  it("T-1565 이름은 빠른 시작 프로젝트, 말투는 표시 언어의 기본값, 설명은 비운다 (ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      const fake = projectsFake([]);
      const create = vi.spyOn(fake.projects, "createProject");
      const { service } = build({ locale, projects: fake.projects });
      expect(service.createQuickStartProject("cli:default")).toStrictEqual({ ok: true });
      expect(create.mock.calls).toEqual([[{ name: QUICK_START_PROJECT_ID, tone: defaultTone(locale) }]]);
    }
  });

  it("T-1565 N4 첫 프로젝트의 파일에는 표시 언어의 기본 말투만 있다 — 옛 리터럴·첫 실행 문장은 없다", () => {
    for (const locale of ["ko", "en"] as const) {
      const dataDir = mkdtempSync(path.join(tmpdir(), "owner-svc-quickstart-"));
      try {
        const store = new ProjectStore({ dataDir });
        const { service } = build({ locale, projects: store, projectKickoff: (name) => `KICKOFF ${name}` });
        expect(service.createQuickStartProject("cli:default").ok).toBe(true);
        const md = readFileSync(path.join(store.projectDir(QUICK_START_PROJECT_ID), "PROJECT.md"), "utf-8");
        expect(md).toContain(`Tone: ${defaultTone(locale)}`);
        expect(md).not.toContain("everyday assistant");
        expect(md).not.toContain("KICKOFF");
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });

  it("T-1565 호출자 판정·바인딩·kickoff 없이 만들고, 생성 뒤 일 다음에 gateway.project.new 한 건", () => {
    const fake = projectsFake([]);
    const logger = new InMemoryStructuredLogger();
    const projectKickoff = vi.fn((name: string) => `KICKOFF ${name}`);
    const logsAtCallback: number[] = [];
    const onProjectCreated = vi.fn((name: string) => {
      fake.calls.push(`onProjectCreated:${name}`);
      logsAtCallback.push(logger.snapshot().length);
    });
    const { service } = build({ projects: fake.projects, onProjectCreated, projectKickoff, logger });

    expect(service.createQuickStartProject("telegram:group:-100")).toStrictEqual({ ok: true });

    expect(fake.calls).toEqual(["createProject:daily", "onProjectCreated:daily"]);
    expect(logsAtCallback).toEqual([0]);
    expect(fake.bindings).toEqual({});
    expect(projectKickoff).not.toHaveBeenCalled();
    const logged = logger.snapshot();
    expect(logged.map((entry) => entry.event)).toEqual(["gateway.project.new"]);
    expect(logged[0]).toMatchObject({ level: "info", channelKey: "telegram:group:-100", described: false });
    expect(logged[0]).not.toHaveProperty("name");
  });

  it("T-1565 이미 있으면 exists 와 저장소의 사유를 그대로 돌려주고 뒤의 일·로그가 없다", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "owner-svc-quickstart-race-"));
    try {
      const store = new ProjectStore({ dataDir });
      store.createProject({ name: QUICK_START_PROJECT_ID, tone: "concise and natural." });
      const duplicate = store.createProject({ name: QUICK_START_PROJECT_ID, tone: "concise and natural." });
      if (duplicate.ok) throw new Error("the duplicate creation must be refused");
      const onProjectCreated = vi.fn();
      const { service, events } = build({ projects: store, onProjectCreated });
      expect(service.createQuickStartProject("cli:default")).toStrictEqual({ ok: false, exists: true, reason: duplicate.reason });
      expect(onProjectCreated).not.toHaveBeenCalled();
      expect(events()).toEqual([]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("T-1565 다른 실패는 exists 가 아니고 사유가 그대로다 — 뒤의 일·로그가 없다", () => {
    const fake = projectsFake([]);
    vi.spyOn(fake.projects, "createProject").mockReturnValue({ ok: false, reason: "disk full" });
    const onProjectCreated = vi.fn();
    const { service, events } = build({ projects: fake.projects, onProjectCreated });
    expect(service.createQuickStartProject("cli:default")).toStrictEqual({ ok: false, exists: false, reason: "disk full" });
    expect(onProjectCreated).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
  });
});

describe("에이전트 도구의 세션 기준 진입점 (T-818)", () => {
  const SESSION = "project:alpha:tg:1:topic:5";

  it("createProjectDetached — 만들고 kickoff·onProjectCreated 1회, 바인딩은 하나도 쓰지 않는다", () => {
    const fake = projectsFake(["alpha"]);
    fake.bindings["telegram:dm:1"] = "alpha";
    const before = { ...fake.bindings };
    const onProjectCreated = vi.fn();
    const projectKickoff = vi.fn((name: string) => `kickoff ${name}`);
    const { service } = build({ projects: fake.projects, onProjectCreated, projectKickoff });
    expect(service.createProjectDetached(TG_OWNER, { name: "beta", purpose: "목적" })).toEqual({
      ok: true,
      created: "beta",
      kickoff: "kickoff beta",
      text: T.project.createdDetached("beta"),
    });
    expect(fake.calls).toEqual(["createProject:beta"]);
    expect(fake.bindings).toEqual(before);
    expect(onProjectCreated).toHaveBeenCalledTimes(1);
  });

  it("createProjectDetached — 이미 있는 이름은 createProject 와 같은 거절 문구, 뒤의 일은 없다", () => {
    const { projects, calls } = projectsFake(["alpha"]);
    const onProjectCreated = vi.fn();
    const { service } = build({ projects, onProjectCreated });
    const detached = service.createProjectDetached(TG_OWNER, { name: "alpha" });
    expect(detached).toMatchObject({ ok: false, kind: "invalid" });
    expect(!detached.ok && detached.text).toBe(T.project.failed(T.project.reasons.exists("alpha"), ""));
    expect(calls).toEqual(["createProject:alpha"]);
    expect(onProjectCreated).not.toHaveBeenCalled();
  });

  it("createProjectDetached — 형식에 맞지 않는 이름도 같은 안내로 거부된다", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "owner-svc-detached-"));
    try {
      const store = new ProjectStore({ dataDir });
      const { service } = build({ projects: store });
      const result = service.createProjectDetached(TG_OWNER, { name: "MyProject" });
      expect(!result.ok && result.text).toBe(T.project.failed(T.project.reasons.invalidNameTry("MyProject", "myproject"), ""));
      expect(store.listProjectNames()).toEqual({ ok: true, value: [] });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("listProjectsInSession — 세션 키의 프로젝트가 지금 프로젝트이고 그 행만 in-use", () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const { service } = build({ projects });
    const listed = service.listProjectsInSession(TG_OWNER, SESSION);
    expect(listed).toMatchObject({ ok: true, current: "alpha", projects: ["alpha", "beta"] });
    if (!listed.ok) throw new Error(listed.text);
    expect(listed.summaries.map(({ name, current, deletable }) => ({ name, current, deletable }))).toEqual([
      { name: "alpha", current: true, deletable: false },
      { name: "beta", current: false, deletable: true },
    ]);
  });

  it("deleteProjectInSession — 세션의 프로젝트는 바인딩 기준과 같은 in-use 문구로 거부, 다른 프로젝트는 보관 이동", async () => {
    const { projects } = projectsFake(["alpha", "beta"]);
    const removeProject = vi.fn<ProjectRemoval>(async (name) => ({ ok: true, archivedTo: `/archive/${name}` }));
    const { service } = build({ projects, removeProject });
    const refused = await service.deleteProjectInSession(TG_OWNER, SESSION, "alpha");
    expect(!refused.ok && refused.text).toBe(T.project.failed(T.project.reasons.inUse("alpha"), T.project.switchFirstHint));
    expect(removeProject).not.toHaveBeenCalled();
    expect(await service.deleteProjectInSession(TG_OWNER, SESSION, "beta")).toMatchObject({ ok: true, deleted: "beta", archivedTo: "/archive/beta" });
    expect(removeProject).toHaveBeenCalledTimes(1);
  });

  it("세 진입점 모두 live-owner 가 아닌 호출자는 거부하고 아무것도 바꾸지 않는다", async () => {
    const { projects, calls } = projectsFake(["alpha", "beta"]);
    const removeProject = vi.fn<ProjectRemoval>();
    const { service } = build({ projects, removeProject });
    const deferred: OwnerCommandCaller = { source: "channel-message", trust: { reach: "owner-only", trust: "deferred-owner" } };
    for (const caller of [TG_GROUP, deferred]) {
      expect(service.listProjectsInSession(caller, SESSION)).toMatchObject({ ok: false, kind: "forbidden" });
      expect(service.createProjectDetached(caller, { name: "zz" })).toMatchObject({ ok: false, kind: "forbidden" });
      expect(await service.deleteProjectInSession(caller, SESSION, "beta")).toMatchObject({ ok: false, kind: "forbidden" });
    }
    expect(calls).toEqual([]);
    expect(removeProject).not.toHaveBeenCalled();
  });
});

describe("browser — /browser login·clear (T-1471)", () => {
  type LoginResult = Awaited<ReturnType<BrowserLoginPort["openLogin"]>>;
  type ClearResult = Awaited<ReturnType<BrowserLoginPort["clearLogin"]>>;

  function portFake(opened: LoginResult = { ok: true, host: "nid.naver.com" }, cleared: ClearResult = { ok: true }) {
    const calls: unknown[][] = [];
    const port: BrowserLoginPort = {
      openLogin: async (projectId, url) => (calls.push(["open", projectId, url]), opened),
      clearLogin: async (projectId) => (calls.push(["clear", projectId]), cleared),
    };
    return { port, calls };
  }
  const withPort = (fake: ReturnType<typeof portFake>, channel: ChannelType = "cli") =>
    build({ browserLogin: fake.port, getSessionChannelType: () => channel });

  it("로그인 성공 — 사이트 호스트가 든 문구와 host 를 돌려주고 포트는 프로젝트 이름·주소로 한 번 불린다", async () => {
    const fake = portFake();
    const { service, events } = withPort(fake);
    const result = await service.browserLogin(RPC, CLI_KEY, "https://nid.naver.com/login");
    expect(result).toEqual({ ok: true, host: "nid.naver.com", text: T.browser.loginOpened("nid.naver.com") });
    expect(fake.calls).toEqual([["open", "alpha", "https://nid.naver.com/login"]]);
    expect(events()).toEqual(["browser.login_command"]);
    expect(service.available.browser).toBe(true);
  });

  it("PM-27 로그인은 사용자 명령으로 연 창에서 하고 사이트 승인을 받지 않는다", async () => {
    const fake = portFake();
    const { service } = withPort(fake);
    // 서비스에는 승인 경로가 아예 없다 — 포트가 정확히 한 번 불리고, 그 호출이 곧 열기다.
    const result = await service.browserLogin(RPC, CLI_KEY, "https://nid.naver.com/");
    expect(result.ok).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]![0]).toBe("open");
  });

  it("거부된 호출자·세션은 포트를 한 번도 부르지 않는다 (R-12)", async () => {
    const fake = portFake();
    const url = "https://a.com/";
    const refusals = [
      await withPort(fake).service.browserLogin(TG_GROUP, TG_DM_KEY, url),
      await withPort(fake, "telegram").service.browserLogin(RPC, TG_DM_KEY, url),
      await withPort(fake).service.browserLogin(RPC, "project:alpha:cron:job-1", url),
      await withPort(fake).service.browserLogin(RPC, "project:alpha:subagent:child", url),
      await withPort(fake).service.browserClear(TG_GROUP, TG_DM_KEY),
      await withPort(fake, "telegram").service.browserClear(RPC, TG_DM_KEY),
      await withPort(fake).service.browserClear(RPC, "project:alpha:cron:job-1"),
    ];
    refusals.forEach((refused, i) => expect(refused, `case ${i}`).toMatchObject({ ok: false }));
    expect(refusals[0]).toEqual({ ok: false, kind: "forbidden", text: T.browser.ownerDmOnly });
    expect(refusals[1]).toEqual({ ok: false, kind: "forbidden", text: T.browser.ownerSessionOnly });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["file:///etc/passwd"],
    ["http://127.0.0.1:1"],
    ["http://192.168.0.1/"],
    ["javascript:alert(1)"],
  ])("R-13 안쪽·웹 아닌 주소 %s 는 주소 거부 문구로 끝난다", async (url) => {
    const { service } = withPort(portFake({ ok: false, reason: "address" }));
    expect(await service.browserLogin(RPC, CLI_KEY, url)).toEqual({ ok: false, kind: "invalid", text: T.browser.refusedAddress(url) });
  });

  it("주소 거부 문구에 넣는 주소는 200자에서 자른다", async () => {
    const { service } = withPort(portFake({ ok: false, reason: "address" }));
    const result = await service.browserLogin(RPC, CLI_KEY, `file:///${"a".repeat(500)}`);
    expect(!result.ok && result.text).toBe(T.browser.refusedAddress(`file:///${"a".repeat(500)}`.slice(0, 200)));
  });

  it("unavailable·failed 는 각자의 문구에 detail 을 싣는다", async () => {
    const unavailable = await withPort(portFake({ ok: false, reason: "unavailable", detail: "no chrome" })).service.browserLogin(RPC, CLI_KEY, "https://a.com");
    expect(unavailable).toEqual({ ok: false, kind: "invalid", text: T.browser.unavailableHere("no chrome") });
    const failed = await withPort(portFake({ ok: false, reason: "failed", detail: "boom" })).service.browserLogin(RPC, CLI_KEY, "https://a.com");
    expect(failed).toEqual({ ok: false, kind: "invalid", text: T.browser.loginFailed("boom") });
  });

  it("PM-27 로그인 상태 지우기 — 성공은 지웠다는 문구, 실패는 detail 이 든 문구", async () => {
    const ok = portFake();
    expect(await withPort(ok).service.browserClear(RPC, CLI_KEY)).toEqual({ ok: true, text: T.browser.cleared });
    expect(ok.calls).toEqual([["clear", "alpha"]]);
    const bad = portFake(undefined, { ok: false, detail: "EBUSY" });
    expect(await withPort(bad).service.browserClear(RPC, CLI_KEY)).toEqual({ ok: false, kind: "invalid", text: T.browser.clearFailed("EBUSY") });
  });

  it("포트가 없으면 unavailable", async () => {
    const { service } = build({ getSessionChannelType: () => "cli" });
    expect(service.available.browser).toBe(false);
    expect(await service.browserLogin(RPC, CLI_KEY, "https://a.com")).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.browser });
    expect(await service.browserClear(RPC, CLI_KEY)).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.browser });
  });

  it("dispatch 는 {name:browser} 를 login·clear 메서드로 보낸다", async () => {
    const fake = portFake();
    const { service } = withPort(fake);
    const scope = { sessionKey: CLI_KEY, bindingKey: "cli:default" };
    expect(await service.dispatch(RPC, { name: "browser", command: { kind: "login", url: "https://a.com" } }, scope)).toMatchObject({
      ok: true,
      host: "nid.naver.com",
    });
    expect(await service.dispatch(RPC, { name: "browser", command: { kind: "clear" } }, scope)).toEqual({ ok: true, text: T.browser.cleared });
    expect(fake.calls).toEqual([["open", "alpha", "https://a.com"], ["clear", "alpha"]]);
  });
});

describe("browser — /browser history (T-1501)", () => {
  const AT = "2026-11-25T01:02:03.000Z";
  const line = (projectId: string, n: number): VisitLine => ({
    v: 3,
    at: AT,
    sessionKey: `project:${projectId}:cli:main`,
    window: "anonymous",
    run: "conversation",
    address: `${projectId}.com/${n}`,
    outcome: "opened",
  });
  /** Stored oldest first per project; `recent` answers newest first, like the store. */
  function readerFake(stored: Record<string, VisitLine[]>) {
    const calls: unknown[][] = [];
    const reader: BrowserVisitLogReader = {
      recent: (projectId, limit) => (calls.push([projectId, limit]), [...(stored[projectId] ?? [])].reverse().slice(0, limit)),
    };
    return { reader, calls };
  }
  const withReader = (fake: ReturnType<typeof readerFake>, channel: ChannelType = "cli") =>
    build({ browserVisits: fake.reader, getSessionChannelType: () => channel });

  it("H-02 세션 키의 프로젝트 기록만, 새것부터 30줄", async () => {
    const stored = { alpha: Array.from({ length: 31 }, (_, i) => line("alpha", i)), beta: [line("beta", 0)] };
    const fake = readerFake(stored);
    const result = await withReader(fake).service.browserHistory(RPC, CLI_KEY);
    expect(fake.calls).toEqual([["alpha", 30]]);
    expect(result.ok).toBe(true);
    const lines = (result.ok ? result.text : "").split("\n");
    expect(lines[0]).toBe(T.browser.historyHeader(30));
    expect(lines).toHaveLength(31);
    expect(lines[1]).toContain("alpha.com/30");
    expect(lines.at(-1)).toContain("alpha.com/1");
    expect(result.ok && result.text).not.toContain("alpha.com/0");
    expect(result.ok && result.text).not.toContain("beta.com");
  });

  it("H-03 기록이 없으면 비었다는 문구 — 오류 아님 (ko·en 둘 다 문구가 있다)", async () => {
    expect(await withReader(readerFake({})).service.browserHistory(RPC, CLI_KEY)).toEqual({ ok: true, text: T.browser.historyEmpty });
    expect(ownerCommandText("en").browser.historyEmpty).not.toBe("");
    expect(T.browser.historyEmpty).not.toBe("");
  });

  it("H-05 그룹 발화자·telegram 기록 세션·cron·subagent 는 login 과 같이 거부되고 기록을 읽지 않는다", async () => {
    const fake = readerFake({ alpha: [line("alpha", 0)] });
    const results = [
      await withReader(fake).service.browserHistory(TG_GROUP, TG_DM_KEY),
      await withReader(fake, "telegram").service.browserHistory(RPC, TG_DM_KEY),
      await withReader(fake).service.browserHistory(RPC, "project:alpha:cron:job-1"),
      await withReader(fake).service.browserHistory(RPC, "project:alpha:subagent:child"),
    ];
    const login = [
      await build({ browserLogin: { openLogin: async () => ({ ok: true, host: "a" }), clearLogin: async () => ({ ok: true }) }, getSessionChannelType: () => "cli" }).service.browserLogin(TG_GROUP, TG_DM_KEY, "https://a.com"),
    ];
    expect(results.every((r) => !r.ok)).toBe(true);
    expect(results[0]).toEqual(login[0]);
    expect(fake.calls).toEqual([]);
  });

  it("H-07 기록 리더가 없으면 login·clear 와 같은 unavailable", async () => {
    const { service } = build({ getSessionChannelType: () => "cli" });
    expect(await service.browserHistory(RPC, CLI_KEY)).toEqual({ ok: false, kind: "unavailable", text: T.unavailable.browser });
  });

  it("dispatch 는 {kind:history} 를 browserHistory 로 보낸다", async () => {
    const fake = readerFake({ alpha: [line("alpha", 0)] });
    const scope = { sessionKey: CLI_KEY, bindingKey: "cli:default" };
    const result = await withReader(fake).service.dispatch(RPC, { name: "browser", command: { kind: "history" } }, scope);
    expect(result.ok && result.text).toContain("alpha.com/0");
  });
});

describe("T-1617 /project — 프로젝트 목록을 못 읽으면 0개와 다르게 답한다", () => {
  /** `projectsFake` 와 같되 목록 읽기만 못 읽음이다. */
  function unreadableProjects(): OwnerCommandProjects {
    const { projects } = projectsFake(["alpha"]);
    return { ...projects, listProjectNames: () => ({ ok: false as const, reason: "projects.json: Unexpected end of JSON input" }) };
  }

  it("T-1617 B9-O1 0개(읽힘)이면 지금처럼 ok 와 '등록된 프로젝트 없음' 문구", () => {
    const { service } = build({ projects: projectsFake([]).projects });
    expect(service.listProjects(TG_OWNER, "telegram:dm:1")).toMatchObject({ ok: true, projects: [], text: T.project.none });
  });

  it("T-1617 B9-O2 못 읽으면 ok:false·invalid·고정 사유와 못 읽음 문구 — '없음' 문구가 아니다", () => {
    const { service } = build({ projects: unreadableProjects() });
    const listed = service.listProjects(TG_OWNER, "telegram:dm:1");
    expect(listed).toEqual({ ok: false, kind: "invalid", text: T.project.unreadable, reason: "project registry unreadable" });
    expect(!listed.ok && listed.text).not.toContain(T.project.none);
  });

  /** A structure double that records which project each call named. */
  function recordingStructure(calls: unknown[]): StructureReviewAdmin {
    return {
      show: (p) => (calls.push(p), "shown"),
      apply: () => "applied",
      reject: () => "rejected",
      undo: () => "undone",
      rename: () => "renamed",
      usage: () => "usage",
    };
  }
  const UNREADABLE = { ok: false, kind: "invalid", text: T.project.unreadable, reason: "project registry unreadable" };

  it("B19 T-1681 O1 못 읽으면 /structure 는 못 읽음 문구로 답하고 구조 검토를 부르지 않는다 (B9-O3 교체)", () => {
    const calls: unknown[] = [];
    const { service } = build({ structure: recordingStructure(calls), projects: unreadableProjects(), getSessionChannelType: () => "cli" });
    const result = service.structure(RPC, CLI_KEY, { kind: "show" });
    expect(result).toEqual(UNREADABLE);
    expect(!result.ok && result.text).not.toBe(T.structure.unknownProject);
    expect(calls).toEqual([]);
  });

  it("B19 T-1681 O2 못 읽으면 /project delete 는 못 읽음 문구로 답하고 삭제·삭제 알림을 부르지 않는다 (B9-O4 교체)", async () => {
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: true, archivedTo: "/archive/alpha" }) as never);
    const onProjectDeleted = vi.fn();
    const { service } = build({ projects: unreadableProjects(), removeProject, onProjectDeleted });
    const result = await service.deleteProject(TG_OWNER, "telegram:dm:1", "alpha");
    expect(result).toEqual(UNREADABLE);
    expect(!result.ok && result.text).not.toContain(T.project.reasons.notFound("alpha"));
    expect(removeProject).not.toHaveBeenCalled();
    expect(onProjectDeleted).not.toHaveBeenCalled();
  });

  it("B19 T-1681 O3 못 읽으면 /project list·/structure·/project delete 세 답이 같다", async () => {
    const { service } = build({ structure: recordingStructure([]), projects: unreadableProjects(), getSessionChannelType: () => "cli" });
    const listed = service.listProjects(TG_OWNER, "telegram:dm:1");
    expect(service.structure(RPC, CLI_KEY, { kind: "show" })).toEqual(listed);
    expect(await service.deleteProject(TG_OWNER, "telegram:dm:1", "x")).toEqual(listed);
  });

  it("B19 T-1681 O4 읽히면 모르는 이름은 지금처럼 '알 수 없는 프로젝트'·'찾을 수 없음' 이다", async () => {
    const { service } = build({ structure: recordingStructure([]), projects: projectsFake(["beta"]).projects, getSessionChannelType: () => "cli" });
    expect(service.structure(RPC, CLI_KEY, { kind: "show" })).toEqual({ ok: false, kind: "invalid", text: T.structure.unknownProject });
    const deleted = await service.deleteProject(TG_OWNER, "telegram:dm:1", "ghost");
    expect(deleted).toMatchObject({ ok: false, kind: "invalid", reason: "project not found: ghost" });
    expect(!deleted.ok && deleted.text).toContain(T.project.reasons.notFound("ghost"));
  });
});

