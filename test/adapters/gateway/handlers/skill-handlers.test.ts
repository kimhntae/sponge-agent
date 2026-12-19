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
      store.writeDraft(root, "deploy", renderSkillFile({ name: "deploy", description: "배포", body: "1." }));
      const draftService = new SkillDraftService({ eligibleSkills: async () => [], locale: "ko", draftStore: store, skillsRootFor: () => root });
      const handlers = buildSkillHandlers({ locale: "ko", skillLoader: makeSkillLoader(dir), logger, draftService });
      const result = await handlers["skill.list"]!({ sessionKey: "project:p:cli:main" }) as Record<string, unknown>;
      expect(result["active"]).toEqual([]);
      expect(result["pending"]).toEqual(["deploy"]);
      expect(result["entries"]).toEqual([{ name: "deploy", tier: "pending", description: "배포" }]);
      // SD-20 (T-267): 재승인 필요 목록이 더해지고 기존 필드는 그대로
      expect(result["needsReapproval"]).toEqual([]);
      // T-284: 모델이 보는 스킬 카탈로그가 더해진다
      // T-1616: 더 새 승인 기록 여부(approvalRecordNewer)가 더해진다
      expect(Object.keys(result)).toEqual(["active", "pending", "entries", "needsReapproval", "approvalRecordNewer", "catalog"]);
    });
  });

  const ok = <T,>(value: T) => ({ ok: true as const, value });
  const notFound = { ok: false as const, error: { kind: "not_found" as const } };
  const listing = { active: ["p"], pending: ["d"], entries: [{ name: "p", tier: "active" as const }], needsReapproval: [], approvalRecordNewer: false };
  function fakeAdmin(over: Partial<SkillDraftAdmin>): SkillDraftAdmin {
    return {
      list: () => ok(listing),
      catalog: async () => ok([{ name: "p", source: "project" as const }, { name: "shared-one", description: "공용", source: "user" as const }]),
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
      expect(result).toEqual({ ...listing, catalog: [{ name: "p", source: "project" }, { name: "shared-one", description: "공용", source: "user" }] });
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
