/**
 * T-268 — 조립(`assembleState`)이 만든 스킬 초안 서비스의 승인이 runtime 대화 기록으로 이어진다.
 * 테스트가 서비스를 직접 만들면 `state.ts` 의 배선(생성 순서·세션 키 정규화·실패 로그)이 빠져도 통과한다.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { renderSkillFile } from "../../../../src/core/skills/skill-paths.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

describe("assembleState — 스킬 승인을 대화 기록에 잇는다 (T-268)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-skill-approval-record-");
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
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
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
    const root = state.projectStore.projectSkillsDir("alpha");
    if (!root) throw new Error("no skills dir");
    new SkillDraftStore({ approvalsFileFor: (dir) => state.projectStore.skillApprovalsFileOf(dir) }).writeDraft(
      root,
      "deploy",
      renderSkillFile({ name: "deploy", description: "d", body: "1. 한다" }),
    );
    return { foundation, state };
  }

  it("C8·C7 조립 뒤 승인 → appendAfterSessionWork 1회, 키는 정규화된 것", async () => {
    const { state } = await assemble();
    const append = vi.spyOn(state.runtime, "appendAfterSessionWork").mockResolvedValue(undefined);
    // Differs from its store form only by an empty segment, which the store key drops.
    const raw = "project:alpha::telegram:dm:42";
    expect(normalizeStoreSessionKey(raw)).not.toBe(raw);

    expect(state.skillDraftService.approve(raw, "deploy").ok).toBe(true);

    expect(append).toHaveBeenCalledTimes(1);
    const [key, text, runId] = append.mock.calls[0]!;
    expect(key).toBe(normalizeStoreSessionKey(raw));
    expect(text).toContain('"deploy" is now active');
    expect(runId).toMatch(/^skill-approved-deploy-\d+$/);
  });

  it("T-272 조립 뒤 삭제 → 휴지통 복구가 각각 대화 기록 한 줄로 이어진다", async () => {
    const { state } = await assemble();
    const append = vi.spyOn(state.runtime, "appendAfterSessionWork").mockResolvedValue(undefined);
    const raw = "project:alpha::telegram:dm:42";
    expect(state.skillDraftService.approve(raw, "deploy").ok).toBe(true);

    append.mockClear();
    expect(state.skillDraftService.remove(raw, "deploy").ok).toBe(true);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]![0]).toBe(normalizeStoreSessionKey(raw));
    expect(append.mock.calls[0]![2]).toMatch(/^skill-removed-deploy-\d+$/);

    append.mockClear();
    const trash = state.skillDraftService.listTrash(raw);
    if (!trash.ok) throw new Error("listTrash failed");
    expect(trash.value).toHaveLength(1);
    expect(state.skillDraftService.restore(raw, trash.value[0]!).ok).toBe(true);
    expect(append).toHaveBeenCalledTimes(1);
    const [key, text, runId] = append.mock.calls[0]!;
    expect(key).toBe(normalizeStoreSessionKey(raw));
    expect(text).toContain('"deploy" is active again');
    expect(runId).toMatch(/^skill-restored-deploy-\d+$/);
  });

  it("SA-13 조립의 승인은 상태 폴더의 기록에 쓰이고, 같은 조립의 로더가 그 기록으로 스킬을 싣는다", async () => {
    const { foundation, state } = await assemble();
    vi.spyOn(state.runtime, "appendAfterSessionWork").mockResolvedValue(undefined);
    expect(state.skillDraftService.approve("project:alpha:cli:main", "deploy").ok).toBe(true);
    const skillsDir = state.projectStore.projectSkillsDir("alpha");
    const record = foundation.dataLayoutPaths.projectState("alpha").skillApprovalsFile;
    expect(state.projectStore.skillApprovalsFileOf(skillsDir)).toBe(record);
    expect(Object.keys(JSON.parse(await readFile(record, "utf-8")) as object)).toEqual(["deploy"]);
    expect(existsSync(path.join(skillsDir, ".approved.json"))).toBe(false);
    const loaded = await state.skillLoader.loadEligibleSkills({ projectSkillsDir: skillsDir });
    expect(loaded.filter((s) => s.source === "project").map((s) => s.name)).toEqual(["deploy"]);
  });

  it("C9 기록이 reject 하면 warn 1건, 승인은 성공, 처리 안 된 reject 없음", async () => {
    const { foundation, state } = await assemble();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      vi.spyOn(state.runtime, "appendAfterSessionWork").mockRejectedValue(new Error("write failed"));

      expect(state.skillDraftService.approve("project:alpha:telegram:dm:42", "deploy").ok).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));

      const warns = foundation.logs().filter((e) => e.event === "skill.approve.record_failed");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ component: "skill-drafts", reason: "write failed" });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
