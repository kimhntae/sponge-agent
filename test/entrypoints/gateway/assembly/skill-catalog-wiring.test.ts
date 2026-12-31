/**
 * T-284 — 조립(`assembleState`)이 만든 스킬 서비스의 카탈로그가 모델이 보는 세 층(번들·공용·프로젝트)을 모두 담는다.
 * 서비스를 직접 만들면 `state.ts` 의 배선(실제 SkillLoader 주입·세션 → 프로젝트 폴더)이 빠져도 통과하므로 조립을 거친다.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleFoundation } from "../../../../src/entrypoints/gateway/assembly/foundation.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { getDefaultConfigPath, getDefaultUserSkillsDir } from "../../../../src/platform/config/default-paths.js";
import { renderSkillFile } from "../../../../src/core/skills/skill-paths.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

async function writeSkill(root: string, name: string, description: string, metadata?: string): Promise<void> {
  await mkdir(path.join(root, name), { recursive: true });
  const body = renderSkillFile({ name, description, body: "1. 한다" });
  const withMeta = metadata ? body.replace(`description: ${description}\n`, `description: ${description}\nmetadata: ${metadata}\n`) : body;
  await writeFile(path.join(root, name, "SKILL.md"), withMeta);
}

/** A project skill loads only with an approval record keyed by its folder (T-1179 D1). */
async function recordApproval(file: string, name: string): Promise<void> {
  const current: Record<string, unknown> = await readFile(file, "utf-8").then(
    (raw) => JSON.parse(raw) as Record<string, unknown>,
    () => ({}),
  );
  current[name] = { approvedAt: "2026-11-09T00:00:00.000Z" };
  await writeFile(file, JSON.stringify(current));
}

describe("assembleState — skill.list 카탈로그가 모델이 보는 스킬을 모두 담는다 (T-284)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-skill-catalog-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  async function assemble() {
    const foundation = await assembleFoundation({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      // Only a run calls the runtime's profile closures; this test runs none.
      profilesAccessor: {} as never,
      installRoot: undefined,
    });
    expect(state.projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
    const projectRoot = state.projectStore.projectSkillsDir("alpha");
    if (!projectRoot) throw new Error("no skills dir");
    const approvalsFile = state.projectStore.skillApprovalsFileOf(projectRoot);
    if (!approvalsFile) throw new Error("no approval record place");
    // The record sits in the state folder, whose parent the assembly has not created yet.
    await mkdir(path.dirname(approvalsFile), { recursive: true });
    return { state, projectRoot, approvalsFile, sharedRoot: getDefaultUserSkillsDir() };
  }

  it("W1 SL-01 번들·공용·프로젝트 스킬이 catalog 에 층과 함께 모두 나오고, list 의 활성은 프로젝트 층뿐이다", async () => {
    const { state, projectRoot, approvalsFile, sharedRoot } = await assemble();
    await writeSkill(sharedRoot, "s-skill", "공용 스킬");
    await writeSkill(projectRoot, "p-skill", "프로젝트 스킬");
    await recordApproval(approvalsFile, "p-skill");

    const catalog = await state.skillDraftService.catalog("project:alpha:cli:main");
    if (!catalog.ok) throw new Error("catalog failed");
    const names = catalog.value.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["web-access", "s-skill", "p-skill"]));
    expect(catalog.value.find((s) => s.name === "s-skill")).toEqual({ name: "s-skill", description: "공용 스킬", source: "user" });
    expect(catalog.value.find((s) => s.name === "web-access")?.source).toBe("bundled");
    expect(catalog.value.find((s) => s.name === "p-skill")?.source).toBe("project");

    const listing = state.skillDraftService.list("project:alpha:cli:main");
    if (!listing.ok) throw new Error("list failed");
    expect(listing.value.active).toEqual(["p-skill"]);
  });

  it("W2 SL-02 같은 이름이 공용·프로젝트에 있으면 catalog 에 하나, 설명·층은 프로젝트 것", async () => {
    const { state, projectRoot, approvalsFile, sharedRoot } = await assemble();
    await writeSkill(sharedRoot, "dup", "공용 설명");
    await writeSkill(projectRoot, "dup", "프로젝트 설명");
    await recordApproval(approvalsFile, "dup");

    const catalog = await state.skillDraftService.catalog("project:alpha:cli:main");
    if (!catalog.ok) throw new Error("catalog failed");
    expect(catalog.value.filter((s) => s.name === "dup")).toEqual([{ name: "dup", description: "프로젝트 설명", source: "project" }]);
  });

  it("W3 게이팅에 걸린 프로젝트 스킬은 catalog 에 없고 관리 목록(list)에는 남는다", async () => {
    const { state, projectRoot, approvalsFile } = await assemble();
    await writeSkill(projectRoot, "gated", "못 쓰는 스킬", '{"sponge": {"requires": {"bins": ["sponge-no-such-bin-t284"]}}}');
    await recordApproval(approvalsFile, "gated");

    const catalog = await state.skillDraftService.catalog("project:alpha:cli:main");
    if (!catalog.ok) throw new Error("catalog failed");
    expect(catalog.value.map((s) => s.name)).not.toContain("gated");
    const listing = state.skillDraftService.list("project:alpha:cli:main");
    if (!listing.ok) throw new Error("list failed");
    expect(listing.value.active).toContain("gated");
  });

  it("T-2420 A1 조건을 못 채운 공용·프로젝트 스킬은 catalog 가 아니라 unmet 이 답한다 (프로젝트는 폴더 이름)", async () => {
    const { state, projectRoot, approvalsFile, sharedRoot } = await assemble();
    const needs = '{"sponge": {"requires": {"bins": ["sponge-no-such-bin-t2420"]}}}';
    await writeSkill(sharedRoot, "s-gated", "공용", needs);
    await writeSkill(projectRoot, "p-folder", "프로젝트", needs);
    const file = path.join(projectRoot, "p-folder", "SKILL.md");
    await writeFile(file, (await readFile(file, "utf-8")).replace("name: p-folder", "name: p-name"));
    await recordApproval(approvalsFile, "p-folder");

    const missing = { missingBins: ["sponge-no-such-bin-t2420"], missingEnvs: [] };
    const unmet = await state.skillDraftService.unmet("project:alpha:cli:main");
    expect(unmet).toEqual({ ok: true, value: [
      { name: "s-gated", source: "user", ...missing },
      { name: "p-folder", source: "project", ...missing },
    ] });
    const catalog = await state.skillDraftService.catalog("project:alpha:cli:main");
    if (!catalog.ok) throw new Error("catalog failed");
    for (const name of ["s-gated", "p-folder", "p-name"]) expect(catalog.value.map((s) => s.name)).not.toContain(name);
  });
});
