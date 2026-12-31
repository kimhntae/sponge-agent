import { readFile } from "node:fs/promises";
import { BuiltinSkillService } from "../../../../src/app/skills/builtin-skill-service.js";
import { createDisabledSkillsSource, saveSkillEnabled } from "../../../../src/platform/config/skill-switches.js";
import { describeConfigWriteRefusal, isConfigWriteRefusal } from "../../../../src/platform/config/config-file.js";
import KO_ERRORS from "../../../../src/contracts/copy/ko/skill-error.json" with { type: "json" };
import { describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSkillHandlers } from "../../../../src/adapters/gateway/handlers/skill-handlers.js";
import { SkillLoader } from "../../../../src/platform/skills/loader.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { SkillDraftService } from "../../../../src/app/skills/skill-draft-service.js";
import { renderSkillFile } from "../../../../src/core/skills/skill-paths.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { SkillDraftAdmin } from "../../../../src/contracts/skills/draft-admin.js";
import { testApprovalsFileFor } from "../../../helpers/skill-approvals.js";
import { seedDraft } from "../../../helpers/skill-draft-seed.js";

const logger = new InMemoryStructuredLogger();

async function withTmpDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "skill-handlers-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeSkillLoader(bundledSkillsDir: string): SkillLoader {
  return new SkillLoader({
    approvalsFileFor: testApprovalsFileFor,
    bundledSkillsDir,
    userSkillsDir: join(bundledSkillsDir, "nonexistent-user"),
    projectSkillsDir: join(bundledSkillsDir, "nonexistent-workspace"),
    logger,
  });
}

const SKILL_MD = `---
name: test-skill
description: A test skill
sponge:
  user-invocable: true
---

# Test Skill

This is a test skill body.
`;

describe("skill-handlers — skills.status", () => {
  it("빈 skills 디렉토리 → 빈 배열", async () => {
    await withTmpDir(async (dir) => {
      const skillLoader = makeSkillLoader(dir);
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader, logger });
      const result = await handlers["skills.status"]!(undefined) as Record<string, unknown>;
      expect(result["total"]).toBe(0);
      expect(result["skills"]).toEqual([]);
    });
  });

  it("eligible skill 목록 반환", async () => {
    await withTmpDir(async (dir) => {
      const skillDir = join(dir, "test-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), SKILL_MD, "utf-8");

      const skillLoader = makeSkillLoader(dir);
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader, logger });
      const result = await handlers["skills.status"]!(undefined) as Record<string, unknown>;
      expect(result["total"]).toBe(1);
      const skills = result["skills"] as Array<Record<string, unknown>>;
      expect(skills[0]?.["name"]).toBe("test-skill");
      expect(skills[0]?.["eligible"]).toBe(true);
    });
  });
});

describe("skill-handlers — skills.bins", () => {
  it("각 스킬의 missingBins, missingEnvs 필드 포함", async () => {
    await withTmpDir(async (dir) => {
      const skillDir = join(dir, "test-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), SKILL_MD, "utf-8");

      const skillLoader = makeSkillLoader(dir);
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader, logger });
      const result = await handlers["skills.bins"]!(undefined) as Record<string, unknown>;
      const skills = result["skills"] as Array<Record<string, unknown>>;
      expect(skills.length).toBe(1);
      expect(skills[0]).toHaveProperty("name");
      expect(skills[0]).toHaveProperty("missingBins");
      expect(skills[0]).toHaveProperty("missingEnvs");
      // skill has no requirements, so both should be empty
      expect(skills[0]?.["missingBins"]).toEqual([]);
      expect(skills[0]?.["missingEnvs"]).toEqual([]);
    });
  });
});

describe("skill-handlers — skill.list", () => {
  it("응답에 entries(이름·티어·설명)와 기존 active·pending이 함께 있다", async () => {
    await withTmpDir(async (dir) => {
      const root = join(dir, "project-skills");
      const store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
      seedDraft(root, "deploy", renderSkillFile({ name: "deploy", description: "배포", body: "1." }));
      const draftService = new SkillDraftService({ eligibleSkills: async () => [], unmetSkills: async () => [], unusedBuiltin: async () => undefined, locale: "ko", draftStore: store, skillsRootFor: () => root });
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader: makeSkillLoader(dir), logger, draftService });
      const result = await handlers["skill.list"]!({ sessionKey: "project:p:cli:main" }) as Record<string, unknown>;
      expect(result["active"]).toEqual([]);
      expect(result["pending"]).toEqual(["deploy"]);
      expect(result["entries"]).toEqual([{ name: "deploy", tier: "pending", description: "배포" }]);
      // SD-20 (T-267): 재승인 필요 목록이 더해지고 기존 필드는 그대로
      expect(result["needsReapproval"]).toEqual([]);
      // T-284: 모델이 보는 스킬 카탈로그가 더해진다
      // T-1616: 더 새 승인 기록 여부(approvalRecordNewer)가 더해진다
      // T-2420: 조건을 못 채운 공용·프로젝트 스킬(unmet)이 더해진다
      expect(Object.keys(result)).toEqual(["active", "pending", "entries", "needsReapproval", "approvalRecordNewer", "catalog", "unmet"]);
    });
  });

  const ok = <T,>(value: T) => ({ ok: true as const, value });
  const notFound = { ok: false as const, error: { kind: "not_found" as const } };
  const listing = { active: ["p"], pending: ["d"], entries: [{ name: "p", tier: "active" as const }], needsReapproval: [], approvalRecordNewer: false };
  function fakeAdmin(over: Partial<SkillDraftAdmin>): SkillDraftAdmin {
    return {
      list: () => ok(listing),
      catalog: async () => ok([{ name: "p", source: "project" as const }, { name: "shared-one", description: "공용", source: "user" as const }]),
      unmet: async () => ok([]),
      listTrash: () => notFound,
      restore: () => notFound,
      show: async () => notFound,
      approve: () => notFound,
      remove: () => notFound,
      discard: () => notFound,
      ...over,
    };
  }

  it("H1 응답 = list 의 기존 필드 그대로 + catalog (T-284)", async () => {
    await withTmpDir(async (dir) => {
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader: makeSkillLoader(dir), logger, draftService: fakeAdmin({}) });
      const result = await handlers["skill.list"]!({ sessionKey: "project:p:cli:main" });
      expect(result).toEqual({ ...listing, catalog: [{ name: "p", source: "project" }, { name: "shared-one", description: "공용", source: "user" }], unmet: [] });
    });
  });

  it("H2 catalog 가 실패하면 부분 응답 없이 오류다 (T-284)", async () => {
    await withTmpDir(async (dir) => {
      const handlers = buildSkillHandlers({
        locale: "ko",
        skillLoader: makeSkillLoader(dir),
        logger,
        draftService: fakeAdmin({ catalog: async () => notFound }),
      });
      await expect(handlers["skill.list"]!({ sessionKey: "project:p:cli:main" })).rejects.toThrow();
    });
  });

  it("T-2420 G1 조건을 못 채운 스킬은 unmet 으로만 실리고 다른 칸은 그대로다", async () => {
    await withTmpDir(async (dir) => {
      const unmet = [{ name: "bad", source: "project" as const, missingBins: ["gh"], missingEnvs: [] }];
      const listOf = async (over: Partial<SkillDraftAdmin>) =>
        await buildSkillHandlers({ locale: "ko", skillLoader: makeSkillLoader(dir), logger, draftService: fakeAdmin(over) })["skill.list"]!({ sessionKey: "project:p:cli:main" }) as Record<string, unknown>;
      expect(await listOf({ unmet: async () => ok(unmet) })).toEqual({ ...(await listOf({})), unmet });
    });
  });

  it("T-2420 G4 unmet 이 실패하면 부분 응답 없이 오류다", async () => {
    await withTmpDir(async (dir) => {
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader: makeSkillLoader(dir), logger, draftService: fakeAdmin({ unmet: async () => notFound }) });
      await expect(handlers["skill.list"]!({ sessionKey: "project:p:cli:main" })).rejects.toThrow();
    });
  });

  it("H3 list 가 실패하면 기존과 같은 오류다 (T-284)", async () => {
    await withTmpDir(async (dir) => {
      const handlers = buildSkillHandlers({
        locale: "ko",
        skillLoader: makeSkillLoader(dir),
        logger,
        draftService: fakeAdmin({ list: () => notFound }),
      });
      await expect(handlers["skill.list"]!({ sessionKey: "project:p:cli:main" })).rejects.toThrow();
    });
  });
});

describe("skill-handlers — sessionKey 기본값", () => {
  it("sessionKey 없이 부르면 기본 프로젝트의 CLI 메인 세션 키로 조회한다", async () => {
    await withTmpDir(async (dir) => {
      const seen: string[] = [];
      const notFound = { ok: false, error: { kind: "not_found" } } as const;
      const draftService: SkillDraftAdmin = {
        list: (sessionKey) => {
          seen.push(sessionKey);
          return { ok: true, value: { active: [], pending: [], entries: [], needsReapproval: [], approvalRecordNewer: false } };
        },
        catalog: async () => ({ ok: true, value: [] }),
        unmet: async () => ({ ok: true, value: [] }),
        listTrash: () => notFound,
        restore: () => notFound,
        show: async () => notFound,
        approve: () => notFound,
        remove: () => notFound,
        discard: () => notFound,
      };
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader: makeSkillLoader(dir), logger, draftService });

      await handlers["skill.list"]!(undefined);
      expect(seen).toEqual(["project:daily:cli:main"]);
    });
  });
});

describe("skill-handlers — 내장 스킬 켜고 끄기 (T-2233)", () => {
  const PARAMS = { sessionKey: "project:alpha:cli:main" };

  /** 내장 `weather` 하나와 실제 설정 파일을 쓰는 핸들러. */
  async function withHandlers(
    config: string | undefined,
    fn: (h: { call: (method: string, params: unknown) => Promise<unknown>; raw: () => Promise<string | undefined>; writes: () => number }) => Promise<void>,
  ): Promise<void> {
    await withTmpDir(async (dir) => {
      const configPath = join(dir, "sponge.config.json");
      if (config !== undefined) await writeFile(configPath, config, "utf-8");
      const bundled = join(dir, "bundled");
      await mkdir(join(bundled, "weather"), { recursive: true });
      await writeFile(join(bundled, "weather", "SKILL.md"), "---\nname: weather\ndescription: d\n---\n\n본문\n", "utf-8");
      const disabledSkills = createDisabledSkillsSource({ configPath });
      const skillLoader = new SkillLoader({
        approvalsFileFor: testApprovalsFileFor,
        bundledSkillsDir: bundled,
        userSkillsDir: join(dir, "user"),
        logger,
        disabledSkills,
      });
      let writes = 0;
      const root = join(dir, "project-skills");
      const draftService = new SkillDraftService({
        eligibleSkills: async () => [],
        unmetSkills: async () => [],
        unusedBuiltin: async () => undefined,
        locale: "ko",
        draftStore: new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor }),
        skillsRootFor: () => root,
      });
      const builtinSkills = new BuiltinSkillService({
        loader: skillLoader,
        skillsRootFor: () => root,
        disabledSkills,
        saveEnabled: (name, enabled) => {
          writes += 1;
          return saveSkillEnabled(configPath, name, enabled);
        },
      });
      const plain = buildSkillHandlers({ locale: "ko", skillLoader, logger, draftService });
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader, logger, draftService, builtinSkills });
      expect(plain["skill.setEnabled"]).toBeUndefined();
      const { builtin: _builtin, ...existing } = (await handlers["skill.list"]!(PARAMS)) as Record<string, unknown>;
      // A8: 기존 필드는 값까지 그대로다.
      expect(existing).toEqual(await plain["skill.list"]!(PARAMS));
      await fn({
        call: async (method, params) => handlers[method]!(params),
        raw: () => readFile(configPath, "utf-8").catch(() => undefined),
        writes: () => writes,
      });
    });
  }

  it("T-2233 A8 skill.list 는 builtin 만 더하고 entries 에 내장을 섞지 않는다", async () => {
    await withHandlers(undefined, async ({ call }) => {
      const list = (await call("skill.list", PARAMS)) as Record<string, unknown>;
      expect(list["builtin"]).toEqual([{ name: "weather", description: "d", enabled: true, missingBins: [], missingEnvs: [] }]);
      expect(list["entries"]).toEqual([]);
    });
  });

  it("T-2233 A3 skill.setEnabled 는 바뀐 상태와 바뀌었는지를 답한다", async () => {
    await withHandlers(undefined, async ({ call }) => {
      const off = { ...PARAMS, name: "weather", enabled: false };
      expect(await call("skill.setEnabled", off)).toMatchObject({ name: "weather", enabled: false, changed: true });
      expect(await call("skill.setEnabled", off)).toMatchObject({ enabled: false, changed: false });
    });
  });

  it("T-2233 A4 A6 틀린 요청과 내장이 아닌 이름은 거부하고 설정을 쓰지 않는다", async () => {
    await withHandlers(undefined, async ({ call, raw, writes }) => {
      for (const enabled of ["false", 0, null, undefined]) {
        await expect(call("skill.setEnabled", { ...PARAMS, name: "weather", enabled })).rejects.toThrow("enabled");
      }
      for (const name of ["", 7, undefined]) {
        await expect(call("skill.setEnabled", { ...PARAMS, name, enabled: false })).rejects.toThrow("name");
      }
      await expect(call("skill.setEnabled", { ...PARAMS, name: "없는이름", enabled: false })).rejects.toThrow(KO_ERRORS.notBuiltin);
      expect(writes()).toBe(0);
      expect(await raw()).toBeUndefined();
    });
  });

  it.each([
    ["파손", "{ 깨짐"],
    ["더 새 판", JSON.stringify({ version: 9999 })],
  ])("T-2233 A7 설정 파일이 %s이면 다른 설정 쓰기와 같은 거부이고 파일이 그대로다", async (_name, config) => {
    await withHandlers(config, async ({ call, raw }) => {
      // `config.patch` 와 같은 길(`rewordingConfigRefusal`)이라 표시 언어의 문장과 원래 거부가 함께 온다.
      const refusal: unknown = await call("skill.setEnabled", { ...PARAMS, name: "weather", enabled: false }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const cause = refusal instanceof Error ? refusal.cause : undefined;
      if (!isConfigWriteRefusal(cause)) throw new Error("설정 쓰기 거부가 아니다", { cause: refusal });
      expect(refusal).toMatchObject({ message: describeConfigWriteRefusal(cause, "ko") });
      expect(await raw()).toBe(config);
    });
  });
});
