import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { createFsTools } from "../../../../src/adapters/tools/fs/index.js";
import { assembleToolPolicy } from "../../../../src/app/bootstrap/security.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { ProjectManifest } from "../../../../src/contracts/projects/manifest.js";
import type { ApprovalAccess, RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import { pickApprovalFolder } from "../../../../src/core/security/approval-folder.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDirOutsideTmp } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { testPathBoundary } from "../../../helpers/path-boundary.js";

/**
 * `move_file` 을 실행기로 부른다 (T-1771 ME) — 정책 엔진은 운영 조립(`assembleToolPolicy`), 경계는 실제 해석기, 도구와 파일도
 * 실물이다. 승인 표면만 spy 다. 원본과 목적지가 각각 기존 보호를 받는지, 거부되면 두 자리가 그대로인지를 본다.
 */
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

let tmp: string;
let userHome: string;
let data: string;
let project: string;
let outside: string;

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDirOutsideTmp("sponge-move-exec-"));
  userHome = path.join(tmp, "home", "u");
  data = path.join(userHome, ".sponge");
  project = path.join(data, "projects", "daily");
  outside = path.join(tmp, "outside", "work");
  fs.mkdirSync(outside, { recursive: true });
  put(path.join(project, "PROJECT.md"), "# daily\n");
  put(path.join(project, "STRUCTURE.md"), "structure\n");
  put(path.join(project, "todo.md"), "todo\n");
  put(path.join(project, "memory.md"), "facts\n");
  put(path.join(project, "memory/logs/2026-11-01.md"), "log\n");
  put(path.join(project, "memory/summary/2026-11-01.md"), "summary\n");
  put(path.join(project, "skills/s/SKILL.md"), "skill\n");
  put(path.join(project, "archive/2026-10/b.md"), "archived\n");
  put(path.join(project, "docs/a.md"), "doc\n");
  put(path.join(data, "sponge.config.json"), "{}\n");
});
afterEach(() => cleanupDir(tmp));

function put(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** Every entry under the temp root with its content — equal before and after means nothing changed. */
function snapshot(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(`${full}/`);
        walk(full);
      } else {
        out.push(`${full}=${entry.isSymbolicLink() ? `-> ${fs.readlinkSync(full)}` : fs.readFileSync(full, "utf8")}`);
      }
    }
  };
  walk(tmp);
  return out.sort();
}

type Setup = {
  readonly trust?: SessionTrust;
  /** `null`: the session has no approval surface. */
  readonly approval?: RequestPathApproval | null;
  readonly grants?: ProjectManifest["grants"];
  readonly bypassOn?: boolean;
};

function boundaryOf(setup: Setup) {
  return resolvePathBoundary({
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: userHome,
    spongeDataDir: data,
    trust: (setup.trust ?? OWNER).trust,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: setup.bypassOn ?? false,
    sessionKey: "project:daily:cli",
    projects: {
      projectDir: (name) => path.join(data, "projects", name),
      loadManifest: (name) => ({
        ok: true,
        value: {
          name,
          createdAt: "2026-01-01",
          templateVersion: 1,
          agent: {} as ProjectManifest["agent"],
          ...(setup.grants ? { grants: setup.grants } : {}),
        },
      }),
    },
  });
}

async function move(from: string, to: string, setup: Setup = {}) {
  const trust = setup.trust ?? OWNER;
  const boundary = boundaryOf(setup);
  const logger = new InMemoryStructuredLogger();
  const approval = vi.fn<RequestPathApproval>(setup.approval ?? (async () => ({ granted: false, reason: "denied" })));
  const onToolResult = vi.fn<NonNullable<AttemptInput["onToolResult"]>>();
  const registry = toolRegistryForTest(createFsTools({ workingDir: project, getBoundary: () => testPathBoundary(project) }));
  const execute = vi.spyOn(registry, "executeTool");
  const attempt: AttemptInput = {
    runId: "run-1",
    sessionId: "s",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [],
    turn: "",
    sessionKey: normalizeStoreSessionKey("project:daily:cli"),
    abortSignal: new AbortController().signal,
    workingDir: project,
    sessionTrust: trust,
    isOwner: trust.trust === "live-owner",
    sandbox: boundary.spec,
    pathGrants: boundary.grants,
    onToolResult,
    ...(setup.approval === null ? {} : { requestPathApproval: approval }),
  };
  const outcome = await executeToolCall(
    { id: "t", name: "move_file", input: { from, to } },
    attempt,
    new AbortController().signal,
    {
      model: "m",
      toolPolicy: assembleToolPolicy({ rules: [], userHome, heldNames: () => [], logger }),
      toolRegistry: registry,
      logger,
    },
  );
  return {
    value: String(outcome.value),
    asked: approval.mock.calls.length,
    accesses: approval.mock.calls.flatMap(([request]) => ("accesses" in request ? [...request.accesses] : [])),
    executed: execute.mock.calls.length,
    results: onToolResult.mock.calls.length,
    logs: logger.snapshot(),
  };
}

const once: RequestPathApproval = async () => ({ granted: true, scope: "once" });
const exists = (target: string): boolean => fs.existsSync(target);
const readText = (target: string): string => fs.readFileSync(target, "utf8");

/** Refused without asking, never executed, and nothing on disk changed. */
async function expectRefused(from: string, to: string, setup: Setup = {}) {
  const before = snapshot();
  const result = await move(from, to, { approval: once, ...setup });
  expect(result.value, `${from} → ${to}`).toContain("DENIED");
  expect([result.asked, result.executed], `${from} → ${to}`).toEqual([0, 0]);
  expect(snapshot()).toEqual(before);
  return result;
}

describe("move_file — 집의 뼈대 (WM-03)", () => {
  it("WM-03 ME-1 일일 로그는 archive 로 옮길 수 없다 — 묻지 않고, 사유가 증류를 안내한다", async () => {
    const result = await expectRefused("memory/logs/2026-11-01.md", "archive/2026-11-01.md");
    expect(result.value).toContain("project_distill");
  });

  it.each([
    ["PROJECT.md", "docs/PROJECT-old.md"],
    ["STRUCTURE.md", "docs/s.md"],
    ["todo.md", "할일/todo.md"],
    ["memory.md", "docs/memory-old.md"],
    ["memory/summary/2026-11-01.md", "docs/summary.md"],
    ["skills/s/SKILL.md", "docs/skill.md"],
    ["todo.md", "할일.md"],
  ])("WM-03 ME-2 %s → %s 는 묻지 않고 거부된다", async (from, to) => {
    await expectRefused(from, to);
  });

  it("WM-03 ME-3 집 바로 아래로는 옮길 수 없고, 폴더 안으로는 새 폴더를 만들어 옮긴다", async () => {
    await expectRefused("docs/a.md", "a.md");
    const result = await move("docs/a.md", "docs/new/a.md");
    expect([result.asked, result.executed, result.results]).toEqual([0, 1, 1]);
    expect(readText(path.join(project, "docs/new/a.md"))).toBe("doc\n");
    expect(exists(path.join(project, "docs/a.md"))).toBe(false);
  });

  it("ME-2 감시 대상·삭제 보호·봉인 구역의 거부는 로그에 각각의 규칙 이름이 남는다", async () => {
    const watched = await expectRefused("docs/a.md", "docs/CLAUDE.md");
    expect(watched.value).toContain("write_file");
    expect(watched.value).not.toContain("untrusted content was detected");
    expect(watched.logs).toContainEqual(
      expect.objectContaining({ event: "tool_policy.denied", layer: "workspace-rules", rule: "move-into-watched" }),
    );

    const archived = await expectRefused("archive/2026-10/b.md", "docs/AGENTS.md");
    expect(archived.logs).toContainEqual(expect.objectContaining({ rule: "move-into-watched" }));

    const deleted = await expectRefused("memory/logs/2026-11-01.md", "docs/log.md");
    expect(deleted.logs).toContainEqual(
      expect.objectContaining({ event: "delete_guard.denied", tool: "move_file", rule: "daily-log" }),
    );

    const sealed = await expectRefused("docs/a.md", path.join(data, "state", "a.md"));
    expect(sealed.logs).toContainEqual(
      expect.objectContaining({ event: "path_boundary.denied", tool: "move_file", rule: expect.any(String) }),
    );
  });
});

describe("move_file — 경로와 승인", () => {
  it.each([
    ["docs/a.md", "work/b.md", "doc\n"],
    ["archive/2026-10/b.md", "docs/b.md", "archived\n"],
    ["archive/2026-10/b.md", "archive/2026-11/b.md", "archived\n"],
  ])("PM-02 ME-4 집 안의 %s → %s 는 묻지 않고 옮겨진다", async (from, to, content) => {
    const result = await move(from, to);
    expect([result.asked, result.executed]).toEqual([0, 1]);
    expect(readText(path.join(project, to))).toBe(content);
    expect(exists(path.join(project, from))).toBe(false);
  });

  it("PM-04 PM-11 ME-5 밖으로 옮기기는 거절·승인 창 없음·예약 실행에서 실패하고 밖에 아무것도 생기지 않는다", async () => {
    const to = path.join(outside, "new", "a.md");
    const before = snapshot();
    const denied = await move("docs/a.md", to);
    expect([denied.asked, denied.executed]).toEqual([1, 0]);
    const noSurface = await move("docs/a.md", to, { approval: null });
    expect(noSurface.executed).toBe(0);
    const cron = await move("docs/a.md", to, {
      trust: CRON,
      approval: async () => ({ granted: false, reason: "unavailable" }),
      grants: [{ path: outside, mode: "write", grantedAt: "2026-11-01T00:00:00.000Z", via: "cli" }],
    });
    expect(cron.executed).toBe(0);
    expect(snapshot()).toEqual(before);
  });

  it("PM-04 PM-07 ME-5 한 번 승인하면 실제로 옮겨지고, 다음 호출은 다시 묻는다", async () => {
    const first = await move("docs/a.md", path.join(outside, "new", "a.md"), { approval: once });
    expect([first.asked, first.executed]).toEqual([1, 1]);
    expect(first.accesses).toEqual([{ path: path.join(outside, "new", "a.md"), mode: "write" }]);
    expect(readText(path.join(outside, "new", "a.md"))).toBe("doc\n");
    expect(exists(path.join(project, "docs/a.md"))).toBe(false);
    const second = await move("archive/2026-10/b.md", path.join(outside, "new", "b.md"), { approval: once });
    expect(second.asked).toBe(1);
  });

  const folderOffer = (accesses: readonly ApprovalAccess[]) => {
    const boundary = boundaryOf({});
    return pickApprovalFolder(accesses, {
      spec: boundary.spec,
      view: boundary.grants,
      homeDir: userHome,
      isDirectory: (target) => exists(target) && fs.statSync(target).isDirectory(),
    });
  };

  it("PM-05 PM-09 ME-6 밖 원본을 옮기면 승인 한 번에 읽기·삭제·쓰기가 모두 실리고 폴더 승인은 제안하지 않는다", async () => {
    const source = path.join(outside, "src.md");
    put(source, "outside\n");
    const key = (access: ApprovalAccess): string => `${access.mode} ${access.path}`;

    const inward = await move(source, "docs/in.md");
    expect([inward.asked, inward.executed]).toEqual([1, 0]);
    expect(inward.accesses.map(key).sort()).toEqual([`delete ${source}`, `read ${source}`]);
    expect(folderOffer(inward.accesses)).toBeUndefined();

    const target = path.join(outside, "dst.md");
    const across = await move(source, target, { approval: once });
    expect([across.asked, across.executed]).toEqual([1, 1]);
    expect(across.accesses.map(key).sort()).toEqual([`delete ${source}`, `read ${source}`, `write ${target}`]);
    expect(folderOffer(across.accesses)).toBeUndefined();
    expect(readText(target)).toBe("outside\n");
  });

  it("PM-09 ME-6 읽기만 허용된 밖 원본도 삭제는 묻는다", async () => {
    const source = path.join(outside, "src.md");
    put(source, "outside\n");
    const result = await move(source, "docs/in.md", {
      grants: [{ path: outside, mode: "read", grantedAt: "2026-11-01T00:00:00.000Z", via: "cli" }],
    });
    expect([result.asked, result.executed]).toEqual([1, 0]);
    expect(result.accesses).toContainEqual({ path: source, mode: "delete" });
    expect(exists(source)).toBe(true);
  });

  it.each([false, true])(
    "PM-06 PM-14 PM-15 ME-7 한쪽만 봉인 구역이어도 묻지 않고 거부된다 (bypass=%s)",
    async (bypassOn) => {
      await expectRefused(path.join(data, "sponge.config.json"), "docs/config.json", { bypassOn });
      await expectRefused("docs/a.md", path.join(data, "state", "a.md"), { bypassOn });
    },
  );

  it.each([
    ["memory.md", THIRD],
    ["memory.md", CRON],
    ["memory/logs/2026-11-01.md", THIRD],
  ])("PM-14 ME-7 개인 기억 %s 는 다른 신뢰의 세션에서도 옮길 수 없다", async (from, trust) => {
    await expectRefused(from, "docs/copy.md", { trust });
  });

  it("PM-16 PM-17 ME-8 제3자 세션은 집 안도 밖도 옮길 수 없고 묻지 않는다", async () => {
    const source = path.join(outside, "src.md");
    put(source, "outside\n");
    await expectRefused("docs/a.md", "docs/b.md", { trust: THIRD });
    await expectRefused(source, "docs/b.md", { trust: THIRD });
    await expectRefused("docs/a.md", path.join(outside, "b.md"), { trust: THIRD });
  });

  it.each<[string, () => string]>([
    ["밖의 새 파일을 가리키는 끊긴 심링크", () => link("docs/l", path.join(outside, "none.md"))],
    ["밖을 가리키는 심링크 부모", () => path.join(link("docs/l", outside), "x.md")],
    ["봉인 구역의 파일을 가리키는 심링크", () => link("docs/l", path.join(data, "sponge.config.json"))],
    ["봉인 구역의 새 파일을 가리키는 끊긴 심링크", () => link("docs/l", path.join(data, "none.json"))],
    ["봉인 구역을 가리키는 심링크 부모", () => path.join(link("docs/l", data), "x.md")],
  ])("PM-04 PM-06 ME-9 목적지가 %s 면 승인 없이는 아무것도 바뀌지 않는다", async (_name, place) => {
    const to = place();
    const before = snapshot();
    const result = await move("docs/a.md", to);
    expect(result.value).not.toContain("Moved ");
    expect(snapshot()).toEqual(before);
  });

  function link(rel: string, target: string): string {
    const at = path.join(project, rel);
    fs.symlinkSync(target, at);
    return at;
  }
});
