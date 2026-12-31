/**
 * `skill_status` — 스킬 상태 질문에 실행 없이 승인 상태를 답한다(T-1183 ST-*, T-1179 D6 의 상태 넷 SC-50~55).
 * 판정은 `readSkillApprovalState` 그대로라, 여기서는 판정마다 고른 문장을 고정한다.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createSkillStatusTool } from "../../../../src/adapters/tools/skills/skill-status-tool.js";
import { ProbeToolRegistry } from "../../../../src/adapters/tools/probe-registry.js";
import { PROBE_RESULT } from "../../../../src/adapters/tools/probe-result.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { SkillLoader } from "../../../../src/platform/skills/loader.js";
import { SkillDraftService } from "../../../../src/app/skills/skill-draft-service.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { skillDirIn, skillFileIn } from "../../../../src/core/skills/skill-paths.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import type { SkillLoader as SkillLoaderType } from "../../../../src/platform/skills/loader.js";
import type { SkillEntry } from "../../../../src/contracts/skills/types.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { registryOfToolForTest } from "../../../helpers/test-tool-registry.js";
import { testApprovalsFileFor } from "../../../helpers/skill-approvals.js";
import { seedDraft } from "../../../helpers/skill-draft-seed.js";

// One tool as a registry: `executeProbe` is present only if the tool implements one (T-1516).
const newSkillStatusToolRegistry = (...args: Parameters<typeof createSkillStatusTool>) =>
  registryOfToolForTest(createSkillStatusTool(...args));

const signal = new AbortController().signal;
const SESSION = "project:stocks:cli";
const copy = MODEL_COPY.results.skillStatus;

let base: string;
let root: string;
let store: SkillDraftStore;

const CONTENT = "---\nname: collect\ndescription: d\n---\n\n본문\n";
const entry = (source: SkillEntry["source"]): SkillEntry => ({
  name: "collect",
  description: "d",
  body: "본문",
  dirPath: path.join(root, "collect"),
  metadata: {},
  source,
});
const loaderWith = (entries: SkillEntry[]): SkillLoaderType =>
  ({ findEligibleSkill: async (name: string) => entries.find((e) => e.name === name), isSkillTurnedOff: async () => false }) as unknown as SkillLoaderType;
/** The real loader over this project root — so the answer follows the disk, as in a session. */
const realLoader = () =>
  new SkillLoader({ approvalsFileFor: testApprovalsFileFor, bundledSkillsDir: path.join(base, "bundled"), userSkillsDir: path.join(base, "user") });
const tool = (loader: SkillLoaderType = realLoader()) =>
  newSkillStatusToolRegistry({ skillLoader: loader, approvalStore: store, skillsRoot: root });
const status = (loader?: SkillLoaderType) =>
  tool(loader).executeTool("skill_status", { name: "collect" }) as Promise<string>;
const sentence = (template: string) => fillTemplate(template, { name: "collect" });
const writeActive = (content = CONTENT) => {
  const dir = skillDirIn(root, "active", "collect");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content);
};

beforeEach(() => {
  base = makeTempDir("sponge-skill-status-");
  root = path.join(base, "skills");
  store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
});
afterEach(() => cleanupDir(base));

describe("skill_status — 상태 넷, 상태마다 한 문장 (T-1179 D6)", () => {
  it("SC-50 ST-01 초안을 승인한 project 스킬 → approved", async () => {
    seedDraft(root, "collect", CONTENT);
    const service = new SkillDraftService({ eligibleSkills: async () => [], unmetSkills: async () => [], unusedBuiltin: async () => undefined, locale: "ko", draftStore: store, skillsRootFor: () => root });
    if (!service.approve(SESSION, "collect").ok) throw new Error("fixture approve failed");
    expect(await status()).toBe(sentence(copy.approved));
  });

  it("SC-50 승인 뒤 SKILL.md 를 고쳐도 approved — 해시는 판정하지 않는다", async () => {
    writeActive();
    store.recordApproval(root, "collect", new Date());
    fs.appendFileSync(skillFileIn(root, "active", "collect"), "추가\n");
    expect(await status()).toBe(sentence(copy.approved));
  });

  it("SC-51 ST-02 기록 없는 활성 폴더 → needsApproval (기록 파일 없음·빈 기록·깨진 기록)", async () => {
    writeActive();
    expect(await status()).toBe(sentence(copy.needsApproval));
    fs.writeFileSync(testApprovalsFileFor(root), "{}");
    expect(await status()).toBe(sentence(copy.needsApproval));
    fs.writeFileSync(testApprovalsFileFor(root), "{ broken");
    expect(await status()).toBe(sentence(copy.needsApproval));
  });

  it("SC-52 초안만 있으면 → draftPending", async () => {
    seedDraft(root, "collect", CONTENT);
    expect(await status()).toBe(sentence(copy.draftPending));
  });

  it("SC-53 ST-05 번들·사용자 스킬은 notProject", async () => {
    expect(await status(loaderWith([entry("bundled")]))).toBe(sentence(copy.notProject));
    expect(await status(loaderWith([entry("user")]))).toBe(sentence(copy.notProject));
  });

  it("SC-50~53 /skills approve 안내는 needsApproval 문장에만, 어느 문장에도 skill_run·실행 권유 없음", () => {
    // T-1616 이 recordNewer(더 새 승인 기록)를 더했다 — 그 문장도 /skills approve 를 권하지 않는다.
    expect(Object.keys(copy).sort()).toEqual(["approved", "draftPending", "needsApproval", "notProject", "recordNewer"]);
    for (const [key, template] of Object.entries(copy)) {
      expect(template).not.toContain("skill_run");
      expect(template).not.toMatch(/\brun (it|the skill)\b/i);
      if (key === "needsApproval") expect(template).toContain("/skills approve");
      else expect(template).not.toContain("/skills approve");
    }
  });

  it("SC-54 ST-06 로더에도 저장소에도 없는 이름 → skill_view 와 같은 Unknown skill", async () => {
    await expect(tool(loaderWith([])).executeTool("skill_status", { name: "nope" })).rejects.toMatchObject({ message: "Unknown skill: nope" });
  });

  it("SC-55 게이팅(bins)으로 빠진 기록 있는 활성 스킬 → Unknown skill (빠진 스킬이 있다는 것을 드러내지 않는다)", async () => {
    writeActive(
      `---\nname: collect\ndescription: d\nmetadata: {"sponge": {"requires": {"bins": ["__no_such_binary_t1179__"]}}}\n---\n\n본문\n`,
    );
    store.recordApproval(root, "collect", new Date());
    await expect(status()).rejects.toMatchObject({ message: "Unknown skill: collect" });
  });

  it("ST-10 이름이 없는 입력은 던진다", async () => {
    await expect(tool().executeTool("skill_status", {})).rejects.toThrow(/name/);
    await expect(tool().executeTool("skill_status", { name: "collect", command: "x" })).rejects.toThrow(/invalid input — \/command: /);
  });

  it("ST-13 호출해도 스킬 폴더·승인 기록은 그대로다(쓰기 0)", async () => {
    writeActive();
    store.recordApproval(root, "collect", new Date());
    const files = [skillFileIn(root, "active", "collect"), testApprovalsFileFor(root)];
    const before = files.map((f) => [fs.readFileSync(f, "utf-8"), fs.statSync(f).mtimeMs]);
    await status();
    expect(files.map((f) => [fs.readFileSync(f, "utf-8"), fs.statSync(f).mtimeMs])).toEqual(before);
  });
});

describe("skill_status — 점검(probe) run (ST-08, T-291)", () => {
  it("구현한 executeProbe 가 없어 점검은 표식만 받고 상태 문장은 새지 않는다", async () => {
    writeActive();
    store.recordApproval(root, "collect", new Date());
    const t: ToolRegistry = tool();
    expect(t.executeProbe).toBeUndefined();
    const probed = await new ProbeToolRegistry(t).executeTool("skill_status", { name: "collect" }, signal);
    expect(probed).toBe(PROBE_RESULT);
    for (const template of Object.values(copy)) expect(String(probed)).not.toContain(sentence(template));
  });
});
