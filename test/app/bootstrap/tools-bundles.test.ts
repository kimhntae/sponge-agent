/**
 * `createToolRegistry` 의 묶음(T-126, T-1526 이후 환경 `ToolEnvironment` + 세션 핸들) — 스킬·distill 의 안쪽 조합이 등록·노출을 지금과 같게 정하는가.
 * 필수 필드는 `optional-deps-fail-closed.types.test.ts`(TY-6*)가 타입 수준에서 고정한다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolRegistry, type ToolEnvironment, type ToolSession } from "../../../src/app/bootstrap/tools.js";
import { SkillDraftStore } from "../../../src/platform/skills/draft-store.js";
import { allowAllGate } from "../../helpers/allow-all-gate.js";
import { fakeToolSession, fakeToolShell, toolEnv } from "../../helpers/tool-session.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "sponge-tool-bundles-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const loader = { findEligibleSkill: async () => undefined } as never;
/** 환경 묶음(T-1526 이후 `ToolEnvironment`)과 세션 핸들 칸 — 세션 키·스킬 루트·셸은 핸들에서 온다. */
type Setup = { env?: Partial<ToolEnvironment>; session?: Partial<ToolSession> };
const STOCKS = normalizeStoreSessionKey("project:stocks:cli:main");
const registryOf = ({ env, session }: Setup = {}) =>
  createToolRegistry(toolEnv(env), fakeToolSession({ workingDir: root, ...session }));
const namesOf = async (setup: Setup = {}) => (await registryOf(setup).listTools()).map((t) => t.name);
const SKILL_TOOLS = ["skill_view", "skill_status", "skill_create", "skill_update"];

describe("도구 레지스트리의 스킬·distill 묶음 (T-126)", () => {
  it("C10 (T-576) 운영 조립의 하위 레지스트리들은 이름이 겹치지 않는다 — 충돌 throw 없이 목록이 나온다", async () => {
    const names = await namesOf({
      env: {
        permissionGate: allowAllGate(),
        skillLoader: loader,
        draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
        projectDistill: { distill: async () => ({ status: "nothing" as const }) },
      },
      session: { key: STOCKS, shell: fakeToolShell(), skillsRoot: root },
    });
    expect(names.length).toBeGreaterThan(SKILL_TOOLS.length);
    expect(new Set(names).size).toBe(names.length);
  });

  it("T7 skills 전부 + bash 면 skill_view·skill_status·skill_create·skill_update 가 다 등록되고 skill_run 은 없다(T-1179)", async () => {
    const names = await namesOf({
      env: { permissionGate: allowAllGate(), skillLoader: loader, draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }) },
      session: { shell: fakeToolShell(), skillsRoot: root },
    });
    expect(names).toEqual(expect.arrayContaining(SKILL_TOOLS));
    expect(names).not.toContain("skill_run");
  });

  it("T8 loader·root 만 있으면 skill_view 만 있다 — 승인 기록을 못 읽는 skill_status 도 없다(ST-07)", async () => {
    const names = await namesOf({ env: { skillLoader: loader }, session: { skillsRoot: root } });
    expect(names).toContain("skill_view");
    expect(names).not.toContain("skill_status");
    expect(names).not.toContain("skill_create");
    expect(names).not.toContain("skill_update");
  });

  it("T9 root 가 없으면 draftStore 가 있어도 쓰기 도구는 없다 — 어댑터의 draftStore && root 조건 그대로", async () => {
    const names = await namesOf({ env: { skillLoader: loader, draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }) } });
    expect(names).toContain("skill_view");
    expect(names).not.toContain("skill_status");
    expect(names).not.toContain("skill_create");
  });

  it("T7·T10 음성 — skills·distill 을 생략하면 그 도구들이 없다", async () => {
    const names = await namesOf();
    for (const name of [...SKILL_TOOLS, "project_distill"]) expect(names).not.toContain(name);
  });

  it("T10 distill 묶음이 있으면 project_distill 이 등록되고 포트는 묶음의 sessionKey 가 가리키는 프로젝트로 불린다", async () => {
    const distill = vi.fn(async (_projectId: string) => ({ status: "nothing" as const }));
    const registry = registryOf({ env: { projectDistill: { distill } }, session: { key: STOCKS } });
    expect((await registry.listTools()).map((t) => t.name)).toContain("project_distill");
    await registry.executeTool("project_distill", {}, new AbortController().signal);
    expect(distill.mock.calls[0]?.[0]).toBe("stocks");
  });

  it("T11 skills.notice 가 돌려준 콜백으로 초안 저장을 알린다", async () => {
    const notice = vi.fn();
    const registry = registryOf({
      env: { skillLoader: loader, draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }) },
      session: { skillsRoot: root, getNotice: () => notice },
    });
    await registry.executeTool("skill_create", { name: "brief", description: "d", body: "본문" }, new AbortController().signal);
    expect(notice).toHaveBeenCalledWith("skill.draft", expect.any(String), expect.objectContaining({ skillDraft: { name: "brief" } }));
  });

  it("T-818 projectAdmin 묶음이 있으면 프로젝트 도구 셋이 등록되고, 없으면 하나도 없다", async () => {
    const projectAdmin: Setup = {
      env: { projectAdmin: { service: () => undefined } },
      session: { key: STOCKS, getTrust: () => ({ reach: "owner-only" as const, trust: "live-owner" as const }) },
    };
    const PROJECT_TOOLS = ["project_list", "project_create", "project_delete"];
    expect(await namesOf(projectAdmin)).toEqual(expect.arrayContaining(PROJECT_TOOLS));
    const without = await namesOf();
    for (const name of PROJECT_TOOLS) expect(without).not.toContain(name);
  });
});
