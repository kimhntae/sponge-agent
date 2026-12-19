import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createSkillWriteTools } from "../../../../src/adapters/tools/skills/skill-write-tools.js";
import { declareSkillDraftPaths } from "../../../../src/adapters/tools/skills/declare-skill-paths.js";
import { declarePathsFor } from "../../../../src/adapters/tools/path-declarations.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { skillFileIn, skillDirIn } from "../../../../src/core/skills/skill-paths.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import type { NoticeOptions } from "../../../../src/contracts/execution.js";
import { toolRegistryForTest, type TestToolRegistry } from "../../../helpers/test-tool-registry.js";
import { testApprovalsFileFor } from "../../../helpers/skill-approvals.js";

const newSkillWriteToolRegistry = (...args: Parameters<typeof createSkillWriteTools>) =>
  toolRegistryForTest(createSkillWriteTools(...args));

/** 테스트의 상대경로 해석 기준 — 프로덕션에서는 조립부가 세션 루트를 채운다. */
const WD = "/tmp";


// T-1255: a refused save throws the sentence the model reads; this returns that sentence.
async function rejectionMessage(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("expected the tool to reject");
}

const VALID = { name: "deploy-check", description: "배포 전 체크", body: "1. pnpm test:all" };

describe("SkillWriteToolRegistry (AC-6)", () => {
  let base: string;
  let root: string;
  let registry: TestToolRegistry;
  let store: SkillDraftStore;

  beforeEach(() => {
    base = makeTempDir("sponge-skillwrite-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
    registry = newSkillWriteToolRegistry({ draftStore: store, skillsRoot: root });
  });

  afterEach(() => cleanupDir(base));

  function seedActive(name: string) {
    const dir = skillDirIn(root, "active", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "기존 활성본");
  }

  it("두 도구를 노출한다 — skill_delete는 없다", async () => {
    const names = (await registry.listTools()).map((t) => t.name).sort();
    expect(names).toEqual(["skill_create", "skill_update"]);
  });

  // ── skill_create ───────────────────────────────────────────────────────────

  it("초안을 pending에 쓰고 frontmatter를 포함한다", async () => {
    const out = await registry.executeTool("skill_create", VALID);
    const written = fs.readFileSync(skillFileIn(root, "pending", "deploy-check"), "utf-8");
    expect(written).toContain("name: deploy-check");
    expect(written).toContain("description: 배포 전 체크");
    expect(written).toContain("1. pnpm test:all");
    expect(String(out)).toContain("pending approval");
  });

  /**
   * 반환 문구가 "직접 쓰지 말라"를 담는지 고정한다.
   * 이게 빠지면 활성 SKILL.md 쓰기를 차단당한 모델이 bash 우회 루프에 빠진다.
   */
  it("반환 문구가 직접 쓰기 금지를 알린다", async () => {
    const out = String(await registry.executeTool("skill_create", VALID));
    expect(out).toContain("NOT active");
    expect(out).toContain("/skills approve deploy-check");
    expect(out).toContain("only with the skill tools"); // T-125: shared skillToolsOnly fragment
  });

  it("동명 활성 스킬이 있으면 거부하고 초안을 만들지 않는다", async () => {
    seedActive("deploy-check");
    const out = await rejectionMessage(registry.executeTool("skill_create", VALID));
    expect(out).toContain("already exists");
    expect(store.listDrafts(root)).toEqual([]);
  });

  // ── skill_update ───────────────────────────────────────────────────────────

  it("활성 스킬이 있으면 수정 초안을 만든다", async () => {
    seedActive("deploy-check");
    await registry.executeTool("skill_update", { ...VALID, body: "수정본" });
    expect(store.readDraft(root, "deploy-check")).toContain("수정본");
    // 활성본은 승인 전까지 그대로다.
    expect(fs.readFileSync(skillFileIn(root, "active", "deploy-check"), "utf-8")).toBe("기존 활성본");
  });

  it("활성 스킬이 없으면 거부한다", async () => {
    const out = await rejectionMessage(registry.executeTool("skill_update", VALID));
    expect(out).toContain("No active skill");
    expect(store.listDrafts(root)).toEqual([]);
  });

  // ── 입력 검증 ──────────────────────────────────────────────────────────────

  it("경로 탈출 이름을 거부하고 파일을 만들지 않는다", async () => {
    const out = await rejectionMessage(registry.executeTool("skill_create", { ...VALID, name: "../escape" }));
    expect(out).toContain("Invalid skill name");
    expect(fs.existsSync(root)).toBe(false);
  });

  it("스키마 미충족 입력은 throw", async () => {
    await expect(registry.executeTool("skill_create", {})).rejects.toThrow(/invalid input/);
    await expect(registry.executeTool("skill_create", { name: "x" })).rejects.toThrow(/invalid input/);
  });

  it("모르는 도구 이름은 throw", async () => {
    await expect(registry.executeTool("skill_delete", VALID)).rejects.toThrow(/unknown tool/);
  });
});

/**
 * 경로 선언 (AC-7 C-2·C-3).
 *
 * `undefined`와 `[]`의 차이가 보안 경계다 — `undefined`는 "검사 대상이 아니다"라 통과하고,
 * `[]`는 "경로를 못 뽑았다"라 `PathBoundaryPolicy`가 거부한다.
 */
describe("스킬 쓰기 툴의 경로 선언 (AC-7)", () => {
  let rootBase: string;
  let ROOT: string;

  // declareSkillDraftPaths가 2026-08-22부터 결과를 realpath로 정규화한다
  // (declare-paths-realpath — PathBoundaryPolicy가 비교하는 sandbox 쪽과 일관되게
  // 맞추기 위함). 순수 문자열(`/home/u/...`)은 호스트마다 정규화 결과가 달라지므로
  // 실제로 존재하는 임시 디렉토리를 쓴다.
  beforeEach(() => {
    rootBase = makeTempDir("sponge-skillwrite-declare-");
    ROOT = path.join(rootBase, "home", "u", ".sponge", "projects", "p1", "skills");
  });
  afterEach(() => cleanupDir(rootBase));

  /** ROOT 밑 상대경로의 정규화된 기대값 — fs-tools.test.ts와 같은 관례. */
  function rp(relFromRoot: string): string {
    return path.join(fs.realpathSync.native(rootBase), path.relative(rootBase, ROOT), relFromRoot);
  }

  it("pending 경로와 파일 전문을 신고한다", () => {
    const declared = declareSkillDraftPaths(ROOT)(VALID);
    expect(declared).toHaveLength(1);
    expect(declared[0]!.path).toBe(rp(".pending/deploy-check/SKILL.md"));
    expect(declared[0]!.mode).toBe("write");
    // 툴이 실제로 쓰는 것과 같은 함수로 만들어지므로 frontmatter가 포함된다.
    if (declared[0]!.mode === "write") {
      expect(declared[0]!.content).toContain("name: deploy-check");
      expect(declared[0]!.content).toContain("1. pnpm test:all");
    }
  });

  /** ★ 활성이 아니라 pending을 신고해야 InjectionWritePolicy가 초안 작성을 막지 않는다. */
  it("활성 티어가 아니라 pending 티어를 신고한다", () => {
    const declared = declareSkillDraftPaths(ROOT)(VALID);
    expect(declared[0]!.path).toContain("/.pending/");
    expect(declared[0]!.path).not.toBe(`${ROOT}/deploy-check/SKILL.md`);
  });

  it("skillsRoot 미제공이면 빈 배열 — undefined가 아니다 (fail-closed)", () => {
    expect(declareSkillDraftPaths(undefined)(VALID)).toEqual([]);
    expect(declarePathsFor("skill_create", VALID, { workingDir: WD })).toEqual([]);
    expect(declarePathsFor("skill_create", VALID, { workingDir: WD })).not.toBeUndefined();
  });

  it("잘못된 입력·이름도 빈 배열", () => {
    expect(declareSkillDraftPaths(ROOT)({})).toEqual([]);
    expect(declareSkillDraftPaths(ROOT)({ ...VALID, name: "../x" })).toEqual([]);
  });

  it("declarePathsFor가 projectSkillsDir을 받아 선언한다", () => {
    const declared = declarePathsFor("skill_update", VALID, { workingDir: WD, projectSkillsDir: ROOT });
    expect(declared).toHaveLength(1);
    expect(declared![0]!.path).toBe(rp(".pending/deploy-check/SKILL.md"));
    // The model named a skill, not a path — there is no written path to show in a refusal (T-074 C9).
    expect(declared![0]!.asWritten).toBeUndefined();
  });
});

describe("초안 저장 notice (T-067)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  let notices: Array<{ kind: string; message: string; options?: NoticeOptions }>;

  beforeEach(() => {
    base = makeTempDir("sponge-skillnotice-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
    notices = [];
  });

  afterEach(() => cleanupDir(base));

  const make = (skillsRoot = root, locale: "ko" | "en" = "ko") =>
    newSkillWriteToolRegistry({
      draftStore: store,
      skillsRoot,
      locale,
      getNotice: () => (kind, message, options) => notices.push({ kind, message, ...(options ? { options } : {}) }),
    });

  it("SKC-15 skill_create 저장 성공 → skill.draft notice 1회, skillDraft.name = 저장한 이름", async () => {
    await make().executeTool("skill_create", VALID);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.kind).toBe("skill.draft");
    expect(notices[0]!.options?.skillDraft).toEqual({ name: "deploy-check" });
    expect(notices[0]!.message).toContain("deploy-check");
  });

  it("SKC-15 skill_update 저장 성공도 notice 1회", async () => {
    const dir = skillDirIn(root, "active", "deploy-check");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "기존 활성본");
    await make().executeTool("skill_update", VALID);
    expect(notices.map((n) => n.options?.skillDraft)).toEqual([{ name: "deploy-check" }]);
  });

  it("SKC-16 이름 형식 오류·중복·없는 스킬 갱신 → notice 0회, 반환 문자열은 그대로", async () => {
    const registry = make();
    expect(await rejectionMessage(registry.executeTool("skill_create", { ...VALID, name: "Bad Name" }))).toContain("Invalid skill name");
    expect(await rejectionMessage(registry.executeTool("skill_update", VALID))).toContain("No active skill named");
    const dir = skillDirIn(root, "active", "deploy-check");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "기존 활성본");
    expect(await rejectionMessage(registry.executeTool("skill_create", VALID))).toContain("already exists");
    expect(notices).toEqual([]);
  });

  it("SKC-16 저장 실패 → notice 0회", async () => {
    // A file where the skills folder should be: the draft cannot be written under it.
    const blocked = path.join(base, "not-a-dir");
    fs.writeFileSync(blocked, "x");
    const out = await rejectionMessage(make(blocked).executeTool("skill_create", VALID));
    expect(out).toContain("Could not save the draft");
    expect(notices).toEqual([]);
  });

  it("SKC-17 notice 경로가 없어도 저장은 성공한다", async () => {
    const registry = newSkillWriteToolRegistry({ draftStore: store, skillsRoot: root, getNotice: () => undefined });
    expect(String(await registry.executeTool("skill_create", VALID))).toContain("pending approval");
    expect(store.listDrafts(root)).toEqual(["deploy-check"]);
  });

  it("SKC-19 모델이 받는 저장 결과는 승인할 수 있는 곳(CLI·소유자 Telegram 1:1)을 함께 알린다", async () => {
    const out = String(await make().executeTool("skill_create", VALID));
    expect(out).toContain("/skills approve deploy-check");
    expect(out).toContain("CLI");
    expect(out).toContain("owner's 1:1 Telegram chat");
  });

  it("SKC-38 모델에게 승인 방법을 사용자에게 다시 안내하지 말라고 알린다", async () => {
    const out = String(await make().executeTool("skill_create", VALID));
    expect(out).toContain("do not repeat them");
    expect(out).not.toContain("ready for review");
  });

  it("폴백(§5 7행) 표시 언어를 받지 않으면 notice 는 폴백 언어 en 이다", async () => {
    const registry = newSkillWriteToolRegistry({
      draftStore: store,
      skillsRoot: root,
      getNotice: () => (kind, message, options) => notices.push({ kind, message, ...(options ? { options } : {}) }),
    });
    await registry.executeTool("skill_create", VALID);
    expect(notices[0]!.message).toContain("Saved the skill draft 'deploy-check'");
  });

  it("SKC-36 notice 문장은 표시 언어를 따른다", async () => {
    await make(root, "en").executeTool("skill_create", VALID);
    expect(notices[0]!.message).toContain("Saved the skill draft 'deploy-check'");
  });
});
