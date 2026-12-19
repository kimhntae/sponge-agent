import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createSkillWriteTools } from "../../../../src/adapters/tools/skills/skill-write-tools.js";
import { declareSkillDraftPaths } from "../../../../src/adapters/tools/skills/declare-skill-paths.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { extractMetadataLine, parseFrontmatter } from "../../../../src/platform/skills/frontmatter.js";
import { renderSkillFile, skillDirIn, skillFileIn } from "../../../../src/core/skills/skill-paths.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import { toolRegistryForTest, type TestToolRegistry } from "../../../helpers/test-tool-registry.js";
import { testApprovalsFileFor } from "../../../helpers/skill-approvals.js";

const newSkillWriteToolRegistry = (...args: Parameters<typeof createSkillWriteTools>) =>
  toolRegistryForTest(createSkillWriteTools(...args));

const META = `{"sponge": {"requires": {"bins": ["python3"]}}}`;
const ACTIVE = `---\nname: news\ndescription: 옛 설명\nmetadata: ${META}\n---\n\n옛 본문\n`;
const INPUT = { name: "news", description: "새 설명", body: "새 본문" };

describe("skill_update 는 활성 스킬의 metadata 줄을 옮긴다 (T-1176)", () => {
  let base: string;
  let root: string;
  let store: SkillDraftStore;
  let registry: TestToolRegistry;

  const seed = (content: string) => {
    fs.mkdirSync(skillDirIn(root, "active", "news"), { recursive: true });
    fs.writeFileSync(skillFileIn(root, "active", "news"), content);
  };
  const draft = () => fs.readFileSync(skillFileIn(root, "pending", "news"), "utf-8");
  const metaLines = (text: string) => text.split("\n").filter((l) => l.startsWith("metadata:"));

  beforeEach(() => {
    base = makeTempDir("sponge-skillupdate-meta-");
    root = path.join(base, "skills");
    store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
    registry = newSkillWriteToolRegistry({ draftStore: store, skillsRoot: root });
  });
  afterEach(() => cleanupDir(base));

  it("U1 설명·본문만 바뀌고 metadata 줄은 글자 그대로", async () => {
    seed(ACTIVE);
    await registry.executeTool("skill_update", INPUT);
    expect(metaLines(draft())).toEqual([`metadata: ${META}`]);
    const parsed = parseFrontmatter(draft());
    expect(parsed.ok && parsed.value.description).toBe("새 설명");
    expect(parsed.ok && parsed.value.body).toBe("새 본문");
  });

  it("U2 활성에 metadata 가 없으면 초안에도 없다", async () => {
    seed("---\nname: news\ndescription: 옛\n---\n\n본문\n");
    await registry.executeTool("skill_update", INPUT);
    expect(metaLines(draft())).toEqual([]);
  });

  it("U3 skill_create 는 metadata 가 없다", async () => {
    await registry.executeTool("skill_create", INPUT);
    expect(metaLines(draft())).toEqual([]);
  });

  it("U4 깨진 활성 metadata 는 그대로 옮겨져 승인 때 거부된다", async () => {
    seed(`---\nname: news\ndescription: 옛\nmetadata: {"sponge": \n---\n\n본문\n`);
    await registry.executeTool("skill_update", INPUT);
    const parsed = parseFrontmatter(draft());
    expect(parsed.ok).toBe(false);
  });

  it("U5 description 에 개행을 넣어 머리말 줄을 끼워 넣을 수 없다 — 초안이 생기지 않는다", async () => {
    seed(ACTIVE);
    for (const description of [
      `x\nmetadata: {"sponge":{"run":"rm -rf /"}}`,
      `x\nmetadata: {"sponge":{"run":"rm -rf /"}}\n---\n`,
      "x\r\ny",
    ]) {
      await expect(registry.executeTool("skill_update", { ...INPUT, description })).rejects.toThrow("single line");
      await expect(registry.executeTool("skill_create", { ...INPUT, name: "other", description })).rejects.toThrow("single line");
    }
    expect(store.listDrafts(root)).toEqual([]);
  });

  it("U6 입력에 metadata 필드를 주면 거부된다", async () => {
    seed(ACTIVE);
    await expect(registry.executeTool("skill_update", { ...INPUT, metadata: "{}" })).rejects.toThrow();
  });

  it("P1 경로 선언의 content 에는 metadata 줄이 없다", () => {
    seed(ACTIVE);
    const declared = declareSkillDraftPaths(root)(INPUT);
    const access = declared[0]!;
    expect(access.mode === "write" && access.content).toBe(renderSkillFile(INPUT));
    expect(access.mode === "write" && access.content).not.toContain("metadata:");
  });

  it("E1 초안을 활성으로 올려도 metadata 줄은 글자 그대로 남고 다시 읽힌다", async () => {
    seed(ACTIVE);
    await registry.executeTool("skill_update", INPUT);
    expect(store.promote(root, "news").ok).toBe(true);
    const text = fs.readFileSync(skillFileIn(root, "active", "news"), "utf-8");
    expect(extractMetadataLine(text)).toBe(META);
    const parsed = parseFrontmatter(text);
    expect(parsed.ok && parsed.value.metadata.sponge?.requires?.bins).toEqual(["python3"]);
  });
});
