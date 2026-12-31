/**
 * T-2437 — 정책이 초안 자리를 판정한 뒤 링크가 바뀌어도 `skill_create`·`skill_update` 는 판정한 자리에만 쓴다.
 * 정책은 운영 조립, 경계와 도구와 파일은 실물이다. 바꾸는 때는 순서로 맞춘다 — 판정 뒤, 실행을 감싼 레지스트리 안
 * (`tool-executor-link-swap.test.ts` 와 같다).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { declareSkillDraftPaths } from "../../../../src/adapters/tools/skills/declare-skill-paths.js";
import { createSkillWriteTools } from "../../../../src/adapters/tools/skills/skill-write-tools.js";
import { assembleToolPolicy } from "../../../../src/app/bootstrap/security.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { ProjectManifest } from "../../../../src/contracts/projects/manifest.js";
import type { RequestPathApproval } from "../../../../src/contracts/security/approval.js";
import type { PathAccess } from "../../../../src/contracts/security/path-access.js";
import type { ToolCallHooks, ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { testApprovalsFileFor } from "../../../helpers/skill-approvals.js";
import { cleanupDir, makeTempDirOutsideTmp } from "../../../helpers/temp-dir.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const KEY = normalizeStoreSessionKey("project:daily:cli");
const LEAKS = /\.nofollow|\/proc\/self\/fd|\/\.vol\//;
const ACTIVE = "---\nname: brief\ndescription: old\n---\n\nold\n";
const TOOLS = ["skill_create", "skill_update"] as const;
type ToolName = (typeof TOOLS)[number];

let tmp: string;
let userHome: string;
let data: string;
let project: string;
let skills: string;
let pending: string;
let store: SkillDraftStore;

function put(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
const read = (target: string): string => fs.readFileSync(target, "utf8");

function snapshot(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      return entry.isFile() ? `${full}=${read(full)}` : full;
    })
    .sort();
}

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDirOutsideTmp("sponge-skill-swap-"));
  userHome = path.join(tmp, "home", "u");
  data = path.join(userHome, ".sponge");
  project = path.join(data, "projects", "daily");
  skills = path.join(project, "skills");
  pending = path.join(skills, ".pending");
  put(path.join(project, "PROJECT.md"), "# daily\n");
  fs.mkdirSync(path.join(pending, "brief"), { recursive: true });
  for (const zone of Object.values(zones())) put(path.join(zone, "kept.txt"), "kept");
  store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
});
afterEach(() => cleanupDir(tmp));

const zones = () => ({
  "사용자 스킬 폴더": dataLayout(data).userSkillsDir,
  "봉인 구역": path.join(data, "config"),
  "다른 프로젝트의 집": path.join(data, "projects", "other", "work"),
});
type Zone = keyof ReturnType<typeof zones>;
const ZONES: readonly Zone[] = ["사용자 스킬 폴더", "봉인 구역", "다른 프로젝트의 집"];

function boundary() {
  return resolvePathBoundary({
    config: DEFAULT_SANDBOX_CONFIG,
    homeDir: userHome,
    spongeDataDir: data,
    trust: OWNER.trust,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
    bypassOn: false,
    sessionKey: "project:daily:cli",
    projects: {
      projectDir: (name) => path.join(data, "projects", name),
      loadManifest: (name) => ({
        ok: true,
        value: { name, createdAt: "2026-01-01", templateVersion: 1, agent: {} as ProjectManifest["agent"] },
      }),
    },
  });
}

const input = { name: "brief", description: "new", body: "fresh words" };

async function run(name: ToolName, swap: () => void = () => undefined) {
  if (name === "skill_update") put(path.join(skills, "brief/SKILL.md"), ACTIVE);
  const { spec, grants } = boundary();
  const inner = new CompositeToolRegistry([...createSkillWriteTools({ draftStore: store, skillsRoot: skills })]);
  const handed: (readonly PathAccess[] | undefined)[] = [];
  const requestPathApproval = vi.fn<RequestPathApproval>(async () => ({ granted: true, scope: "once" }));
  const toolRegistry: ToolRegistry = {
    listTools: () => inner.listTools(),
    executeTool: (tool: string, given: unknown, signal: AbortSignal, hooks?: ToolCallHooks) => {
      handed.push(hooks?.judgedPaths);
      swap();
      return inner.executeTool(tool, given, signal, ...(hooks ? ([hooks] as const) : []));
    },
  };
  const logger = new InMemoryStructuredLogger();
  const attempt: AttemptInput = {
    runId: "run-1",
    sessionId: "S1",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [],
    turn: "",
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    workingDir: project,
    projectSkillsDir: skills,
    sessionTrust: OWNER,
    isOwner: true,
    sandbox: spec,
    pathGrants: grants,
    requestPathApproval,
  };
  const outcome = await executeToolCall({ id: "t", name, input }, attempt, new AbortController().signal, {
    model: "m",
    toolPolicy: assembleToolPolicy({ rules: [], userHome, heldNames: () => [], logger }),
    toolRegistry,
    logger,
  });
  return { text: outcome.text, isError: outcome.isError, asked: requestPathApproval.mock.calls.length, handed };
}

const replaceFolder = (folder: string, to: string): void => {
  fs.renameSync(folder, `${folder}-aside`);
  fs.symlinkSync(to, folder);
};
const draftFile = (): string => path.join(pending, "brief/SKILL.md");

/** 스킬 폴더를 처음부터 링크로 둔다. 진짜 폴더를 돌려준다. */
function linkSkills(real: string): void {
  fs.rmSync(skills, { recursive: true });
  fs.mkdirSync(real, { recursive: true });
  fs.symlinkSync(real, skills);
}

describe.each(TOOLS)("%s", (tool) => {
  describe.each(ZONES)("판정 뒤 %s 로 바꾼다", (zone) => {
    it.each<[string, () => string]>([
      ["초안 폴더", () => path.join(pending, "brief")],
      ["그 위 폴더", () => pending],
    ])("PM-06 PM-19 SK-1 %s 가 링크가 되면 오류로 끝나고 그 너머에 아무것도 쓰지 않는다", async (_name, folder) => {
      const target = zones()[zone];
      const before = snapshot(target);
      const out = await run(tool, () => replaceFolder(folder(), target));
      expect(out.isError).toBe(true);
      expect(snapshot(target)).toEqual(before);
      expect(out.asked).toBe(0);
      expect(out.text).not.toMatch(LEAKS);
    });
  });

  it("PM-06 SK-2 초안 파일 자리만 봉인 파일로 가는 링크가 되면 링크가 초안으로 바뀔 뿐이다", async () => {
    const sealed = path.join(zones()["봉인 구역"], "kept.txt");
    const out = await run(tool, () => fs.symlinkSync(sealed, draftFile()));
    expect(out.isError).toBe(false);
    expect(read(sealed)).toBe("kept");
    expect(fs.lstatSync(draftFile()).isFile()).toBe(true);
    expect(read(draftFile())).toContain("fresh words");
  });

  it("SK-4 저장소가 받는 경로는 판정한 경로다", async () => {
    linkSkills(path.join(project, "real-skills"));
    const write = vi.spyOn(store, "writeDraft");
    const { handed } = await run(tool);
    const judged = path.join(project, "real-skills/.pending/brief/SKILL.md");
    expect(handed[0]?.map((access) => access.path)).toEqual([judged]);

    // 판정 없이 바로 부른 도구도 선언과 같은 답을 쓴다.
    expect(declareSkillDraftPaths(skills)(input)).toMatchObject([{ path: judged }]);
    await new CompositeToolRegistry([...createSkillWriteTools({ draftStore: store, skillsRoot: skills })]).executeTool(
      tool,
      input,
      new AbortController().signal,
    );
    expect(write.mock.calls.map(([, file]) => file)).toEqual([judged, judged]);
  });

  it.each<[string, () => string, number]>([
    ["집 안 다른 폴더", () => path.join(project, "real-skills"), 0],
    ["승인한 집 밖 폴더", () => path.join(tmp, "outside/skills"), 1],
  ])("PM-07 SK-5 스킬 폴더가 처음부터 %s 로 가는 링크면 그 폴더에 저장된다", async (_name, real, asked) => {
    linkSkills(real());
    const out = await run(tool);
    expect(out).toMatchObject({ isError: false, asked });
    expect(read(path.join(real(), ".pending/brief/SKILL.md"))).toContain("fresh words");
  });

  it("SK-6 판정 때 이미 초안 자리가 집 안 파일로 가는 링크면 판정한 그 파일에 쓴다", async () => {
    const target = path.join(project, "work/note.md");
    put(target, "old");
    fs.symlinkSync(target, draftFile());
    expect((await run(tool)).isError).toBe(false);
    expect(read(target)).toContain("fresh words");
    expect(fs.readlinkSync(draftFile())).toBe(target);
  });

  it("PM-06 SK-6 판정 때 이미 봉인 파일로 가는 링크면 묻지 않고 거부한다", async () => {
    const sealed = path.join(zones()["봉인 구역"], "kept.txt");
    fs.symlinkSync(sealed, draftFile());
    // 거부는 실행 오류가 아니다: 도구가 불리지 않은 것으로 본다.
    expect(await run(tool)).toMatchObject({ asked: 0, handed: [] });
    expect(read(sealed)).toBe("kept");
  });
});

it("SK-3 처음부터 링크인 스킬 폴더를 판정 뒤 돌려도 판정한 폴더에 쓴다", async () => {
  const real = path.join(project, "real-skills");
  linkSkills(real);
  const shared = zones()["사용자 스킬 폴더"];
  const before = snapshot(shared);
  const out = await run("skill_create", () => {
    fs.unlinkSync(skills);
    fs.symlinkSync(shared, skills);
  });
  expect(out.isError).toBe(false);
  expect(read(path.join(real, ".pending/brief/SKILL.md"))).toContain("fresh words");
  expect(snapshot(shared)).toEqual(before);
});
