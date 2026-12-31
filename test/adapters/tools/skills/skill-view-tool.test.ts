import { createSkillStatusTool } from "../../../../src/adapters/tools/skills/skill-status-tool.js";
import { SkillDraftStore } from "../../../../src/platform/skills/draft-store.js";
import { SkillLoader as RealSkillLoader } from "../../../../src/platform/skills/loader.js";
import { testApprovalsFileFor } from "../../../helpers/skill-approvals.js";
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { decidePathTier } from "../../../../src/core/security/path-tier.js";
import { makeGuideBoundaryFixture } from "../../../helpers/guide-boundary-fixture.js";
import { makeTempDir, cleanupDir } from "../../../helpers/temp-dir.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { createSkillViewTool } from "../../../../src/adapters/tools/skills/skill-view-tool.js";
import type { SkillLoader } from "../../../../src/platform/skills/loader.js";
import type { SkillEntry } from "../../../../src/contracts/skills/types.js";
import type { StructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { toolRegistryForTest } from "../../../helpers/test-tool-registry.js";
import { seedDraft } from "../../../helpers/skill-draft-seed.js";

const newSkillViewToolRegistry = (...args: Parameters<typeof createSkillViewTool>) =>
  toolRegistryForTest([createSkillViewTool(...args)]);

const signal = new AbortController().signal;

const GITHUB: SkillEntry = {
  name: "github",
  description: "gh CLI",
  body: "# GitHub Skill\nUse `gh pr checks`.",
  dirPath: "/skills/github",
  metadata: {},
  source: "bundled",
};

/** 게이팅(`isEligible`)을 통과한 스킬만 반환하는 로더 — 실제 계약과 동일. */
function loaderWith(entries: SkillEntry[]): SkillLoader {
  return {
    findEligibleSkill: async (name: string) => entries.find((e) => e.name === name),
    isSkillTurnedOff: async () => false,
  } as unknown as SkillLoader;
}

/** `findEligibleSkill`에 실제로 전달된 override를 기록하는 spy 로더. */
function spyLoader(entries: SkillEntry[]) {
  const calls: Array<{ projectSkillsDir?: string }> = [];
  const loader = {
    findEligibleSkill: async (name: string, overrides?: { projectSkillsDir?: string }) => {
      calls.push(overrides ?? {});
      return entries.find((e) => e.name === name);
    },
    isSkillTurnedOff: async () => false,
  } as unknown as SkillLoader;
  return { loader, calls };
}

/** What `skill_view` returns for a skill with no approval line: the body, a blank line, the folder line. */
// T-1255: a failed skill_view throws the sentence the model reads; this returns that sentence.
async function rejectionMessage(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("expected the tool to reject");
}

function withFolder(e: SkillEntry): string {
  return `${e.body}\n\n${fillTemplate(MODEL_COPY.results.skillView.folder, { dir: e.dirPath })}`;
}

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
}

describe("skill_view", () => {
  it("적격 스킬의 본문을 반환한다", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([GITHUB]));
    expect(await registry.executeTool("skill_view", { name: "github" }, signal)).toBe(withFolder(GITHUB));
  });

  it("SV-DIR-1 결과는 본문 뒤에 그 스킬 폴더의 절대경로 한 줄을 포함하고 그 경로는 실제 디렉토리다", async () => {
    const dir = makeTempDir("sponge-skill-view-dir-");
    try {
      const entry: SkillEntry = { ...GITHUB, dirPath: dir };
      const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([entry]));
      const out = (await registry.executeTool("skill_view", { name: "github" }, signal)) as string;
      expect(out.startsWith(`${entry.body}\n\n`)).toBe(true);
      const lines = out.split("\n");
      const folderLines = lines.filter((l) => l.includes(dir));
      expect(folderLines).toHaveLength(1);
      expect(folderLines[0]).toBe(fillTemplate(MODEL_COPY.results.skillView.folder, { dir }));
      expect(path.isAbsolute(dir)).toBe(true);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    } finally {
      cleanupDir(dir);
    }
  });

  it("미존재 스킬은 Unknown skill", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([GITHUB]));
    await expect(registry.executeTool("skill_view", { name: "nope" }, signal)).rejects.toMatchObject({
      message: "Unknown skill: nope",
    });
  });

  /**
   * 게이팅(`requires.bins` 미충족 등)으로 걸러진 스킬은 `loadEligibleSkills()` 결과에 없다.
   * 응답이 미존재와 **같아야** 한다 — 다르면 스킬의 존재 자체가 노출된다.
   */
  it("게이팅으로 걸러진 스킬도 미존재와 같은 응답", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([]));
    const gated = await rejectionMessage(registry.executeTool("skill_view", { name: "github" }, signal));
    const missing = await rejectionMessage(registry.executeTool("skill_view", { name: "nope" }, signal));
    expect(gated).toBe("Unknown skill: github");
    expect(String(gated).replace("github", "X")).toBe(String(missing).replace("nope", "X"));
  });

  // T-1303: an unapproved folder or a pending draft gets skill_status's sentence, as a failed call.
  describe("승인 대기 스킬 (T-1303)", () => {
    const root = "/nonexistent-skills-root";
    const store = (active: string[], drafts: string[]) => ({
      hasActive: (_root: string, name: string) => active.includes(name),
      hasDraft: (_root: string, name: string) => drafts.includes(name),
      readApprovalRecord: () => ({ kind: "read" as const, manifest: {} }),
    });
    const viewWith = (active: string[], drafts: string[]): ToolRegistry =>
      newSkillViewToolRegistry(loaderWith([]), root, undefined, store(active, drafts));

    it("승인 기록 없는 프로젝트 스킬은 needsApproval 문장으로 실패한다", async () => {
      const message = await rejectionMessage(viewWith(["naver"], []).executeTool("skill_view", { name: "naver" }, signal));
      expect(message).toBe(fillTemplate(MODEL_COPY.results.skillStatus.needsApproval, { name: "naver" }));
    });

    it("초안만 있는 스킬은 draftPending 문장으로 실패한다", async () => {
      const message = await rejectionMessage(viewWith([], ["naver"]).executeTool("skill_view", { name: "naver" }, signal));
      expect(message).toBe(fillTemplate(MODEL_COPY.results.skillStatus.draftPending, { name: "naver" }));
    });

    it("폴더도 초안도 없으면 Unknown skill", async () => {
      const message = await rejectionMessage(viewWith(["other"], []).executeTool("skill_view", { name: "ghost" }, signal));
      expect(message).toBe("Unknown skill: ghost");
    });

    it("store 가 없으면 지금처럼 Unknown skill", async () => {
      const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([]), root);
      const message = await rejectionMessage(registry.executeTool("skill_view", { name: "naver" }, signal));
      expect(message).toBe("Unknown skill: naver");
    });
  });

  /** 응답은 같고 로그는 다르다 — 진단은 가능해야 한다. */
  it("실패는 로그에 남는다", async () => {
    const logger = makeLogger();
    const registry: ToolRegistry = newSkillViewToolRegistry(
      loaderWith([]),
      undefined,
      logger as unknown as StructuredLogger,
    );
    await rejectionMessage(registry.executeTool("skill_view", { name: "nope" }, signal));
    expect(logger.info).toHaveBeenCalledWith("tool.skill_view.not_found", { requested: "nope" });
  });

  it("성공은 이름·source·본문 크기를 남긴다", async () => {
    const logger = makeLogger();
    const registry: ToolRegistry = newSkillViewToolRegistry(
      loaderWith([GITHUB]),
      undefined,
      logger as unknown as StructuredLogger,
    );
    await registry.executeTool("skill_view", { name: "github" }, signal);
    expect(logger.info).toHaveBeenCalledWith(
      "tool.skill_view.loaded",
      expect.objectContaining({ skill: "github", source: "bundled" }),
    );
  });

  it("스키마 미충족 입력은 예외", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([GITHUB]));
    await expect(registry.executeTool("skill_view", {}, signal)).rejects.toThrow(/invalid input/);
  });

  it("skillsRoot 생성자 인자를 세션의 projectSkillsDir override로 전달한다", async () => {
    const { loader, calls } = spyLoader([GITHUB]);
    const registry: ToolRegistry = newSkillViewToolRegistry(loader, "/projects/daily/skills");
    await registry.executeTool("skill_view", { name: "github" }, signal);
    expect(calls).toEqual([{ projectSkillsDir: "/projects/daily/skills" }]);
  });

  it("도구 정의는 skill_view 하나", async () => {
    const tools = await newSkillViewToolRegistry(loaderWith([])).listTools();
    expect(tools.map((t) => t.name)).toEqual(["skill_view"]);
  });
});

/**
 * 사전 점검(프로브)에서도 본문을 돌려준다 — run 20261017_cron-dry-run-skill-view §5 (SV-01~04).
 *
 * 점검에서 표식만 돌려주면 모델이 스킬 본문을 못 봐 다음 도구(bash 등)를 고르지 않고, 점검이
 * "막히는 것 없음"으로 거짓 통과한다(2026-10-16 실사용). 결과는 실제 실행과 **같아야** 한다 —
 * 다르면 점검이 다른 세계를 본다.
 */
describe("skill_view — executeProbe", () => {
  it("SV-01 적격 스킬(승인 store 없음): executeProbe 결과가 executeTool 과 같고 본문이다", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([GITHUB]));
    const probed = await registry.executeProbe!("skill_view", { name: "github" }, signal);
    expect(probed).toEqual(await registry.executeTool("skill_view", { name: "github" }, signal));
    expect(probed).toContain("gh pr checks");
  });

  it("SV-02 미존재 스킬: executeTool 과 같은 Unknown skill 응답", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([GITHUB]));
    const probed = await rejectionMessage(registry.executeProbe!("skill_view", { name: "nope" }, signal));
    expect(probed).toEqual(await rejectionMessage(registry.executeTool("skill_view", { name: "nope" }, signal)));
  });

  it("SV-03 게이팅으로 걸러진 스킬: executeTool 과 같고 미존재와도 같은 응답", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([]));
    const probed = await rejectionMessage(registry.executeProbe!("skill_view", { name: "github" }, signal));
    expect(probed).toEqual(await rejectionMessage(registry.executeTool("skill_view", { name: "github" }, signal)));
    expect(probed).toBe("Unknown skill: github");
  });

  it("SV-04 스키마 미충족 입력은 executeTool 과 마찬가지로 던진다", async () => {
    const registry: ToolRegistry = newSkillViewToolRegistry(loaderWith([GITHUB]));
    await expect(registry.executeProbe!("skill_view", {}, signal)).rejects.toThrow(/invalid input/);
  });
});

describe("skill_view — 승인 줄·옛 실행 줄 없음 (T-1179 D6 · T-1186)", () => {
  const entry = (metadata: SkillEntry["metadata"], source: SkillEntry["source"] = "project"): SkillEntry => ({
    name: "crawl",
    description: "d",
    body: "본문",
    dirPath: "/projects/daily/skills/crawl",
    metadata,
    source,
  });
  const registry = (e: SkillEntry): ToolRegistry => newSkillViewToolRegistry(loaderWith([e]), "/projects/daily/skills");
  const view = async (e: SkillEntry) => (await registry(e).executeTool("skill_view", { name: "crawl" }, signal)) as string;
  it("SC-56 기록된 project 스킬, run 없음 → 본문+폴더 줄만 (승인 줄·옛 실행 줄 없음)", async () => {
    const e = entry({});
    expect(await view(e)).toBe(withFolder(e));
    expect(MODEL_COPY.results.skillView).not.toHaveProperty("approval");
  });

  it("LR-V02 옛 실행 줄 문구는 모델 문구 카탈로그에 없다", () => {
    expect(MODEL_COPY.results.skillView).not.toHaveProperty("legacyRunLine");
  });

  it("SC-59 SV-08~13 점검(probe) run 의 skill_view 는 대화와 바이트 동일 — 본문+폴더 줄", async () => {
    for (const e of [entry({}), entry({ sponge: { requires: { bins: ["gh"] } } }), entry({}, "bundled"), entry({}, "user")]) {
      const r = registry(e);
      const probe = (await r.executeProbe!("skill_view", { name: "crawl" }, signal)) as string;
      expect(probe).toBe(await r.executeTool("skill_view", { name: "crawl" }, signal));
      expect(probe).toBe(withFolder(e));
    }
    const r = registry(entry({}));
    await expect(r.executeProbe!("skill_view", { name: "nope" }, signal)).rejects.toMatchObject({ message: "Unknown skill: nope" });
    await expect(r.executeProbe!("skill_view", {}, signal)).rejects.toThrow(/invalid input/);
  });
});

/** 명세 PM-22 — skill_view 가 준 폴더 줄의 경로가 번들 스킬 폴더의 읽기 허용 경계 안에 있다(실제 해석기 결과로 판정). */
describe("skill_view — 폴더 줄과 경로 경계 (PM-22)", () => {
  it("PM-22 skill_view 가 준 폴더 아래 딸린 파일을 묻지 않고 읽는다", async () => {
    const f = makeGuideBoundaryFixture();
    try {
      const entry: SkillEntry = { ...GITHUB, name: "web-access", dirPath: path.dirname(f.skillMd), source: "bundled" };
      const out = (await newSkillViewToolRegistry(loaderWith([entry])).executeTool(
        "skill_view",
        { name: "web-access" },
      )) as string;
      const [head, tail] = MODEL_COPY.results.skillView.folder.split("{{dir}}") as [string, string];
      const start = out.indexOf(head) + head.length;
      const dir = out.slice(start, out.indexOf(tail, start));
      expect(dir).toBe(entry.dirPath);
      const boundary = f.boundary({ trust: "live-owner", bundledSkillsDir: f.bundledSkillsDir });
      for (const target of [path.join(dir, "SKILL.md"), path.join(dir, "scripts", "fetch.sh")]) {
        expect(decidePathTier({ path: target, mode: "read" }, boundary.spec, boundary.grants).tier, target).toBe("free");
      }
    } finally {
      f.cleanup();
    }
  });
});

describe("꺼진 내장 스킬 — skill_view 와 skill_status 가 같은 말을 한다 (T-2233)", () => {
  const SIGNAL = new AbortController().signal;
  const MISSING_BIN = "t2233-no-such-bin";
  const MISSING_ENV = "T2233_NO_SUCH_ENV";
  const UNMET = `metadata: {"sponge": {"requires": {"bins": ["${MISSING_BIN}"], "env": ["${MISSING_ENV}"]}}}\n`;
  const md = (name: string, extra = "") => `---\nname: ${name}\ndescription: d\n${extra}---\n\n${name} 본문\n`;
  const offSentence = (name: string) => fillTemplate(MODEL_COPY.results.skillSwitch.turnedOff, { name });

  async function withTools(
    off: string[],
    fn: (t: {
      put: (tier: "bundled" | "user", name: string, extra?: string) => void;
      draft: (name: string) => void;
      view: (name: string) => Promise<unknown>;
      status: (name: string) => Promise<unknown>;
    }) => Promise<void>,
  ): Promise<void> {
    const base = makeTempDir("sponge-skill-off-tools-");
    try {
      const skillsRoot = path.join(base, "project", "skills");
      const store = new SkillDraftStore({ approvalsFileFor: testApprovalsFileFor });
      const skillLoader = new RealSkillLoader({
        approvalsFileFor: testApprovalsFileFor,
        bundledSkillsDir: path.join(base, "bundled"),
        userSkillsDir: path.join(base, "user"),
        disabledSkills: async () => new Set(off),
      });
      const deps = { skillLoader, approvalStore: store, skillsRoot };
      const tools = toolRegistryForTest([createSkillViewTool(skillLoader, skillsRoot, undefined, store), createSkillStatusTool(deps)]);
      await fn({
        put: (tier, name, extra) => {
          const dir = path.join(base, tier, name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, "SKILL.md"), md(name, extra));
        },
        draft: (name) => void seedDraft(skillsRoot, name, md(name)),
        view: (name) => tools.executeTool("skill_view", { name }, SIGNAL),
        status: (name) => tools.executeTool("skill_status", { name }, SIGNAL),
      });
    } finally {
      cleanupDir(base);
    }
  }

  it("T-2233 V1 V2 소유자가 껐다고 답한다 — skill_view 는 실패로, skill_status 는 답으로", async () => {
    await withTools(["a"], async (t) => {
      t.put("bundled", "a");
      const viewed = await rejectionMessage(t.view("a"));
      expect(viewed).toBe(offSentence("a"));
      expect(viewed).not.toContain("Unknown skill");
      expect(viewed).not.toContain("a 본문");
      expect(await t.status("a")).toBe(viewed);
    });
  });

  it("T-2233 V3 조건 미충족은 없는 이름과 같은 답이고 빠진 것의 이름을 말하지 않는다", async () => {
    await withTools([], async (t) => {
      t.put("bundled", "a", UNMET);
      for (const ask of [t.view, t.status]) {
        const unmet = await rejectionMessage(ask("a"));
        expect(unmet).toContain("Unknown skill");
        expect(unmet).toBe((await rejectionMessage(ask("zzz"))).replaceAll("zzz", "a"));
        expect(unmet).not.toContain(MISSING_BIN);
        expect(unmet).not.toContain(MISSING_ENV);
      }
    });
  });

  it("T-2233 V4 꺼졌고 조건도 안 맞으면 껐다고만 답한다", async () => {
    await withTools(["a"], async (t) => {
      t.put("bundled", "a", UNMET);
      expect(await rejectionMessage(t.view("a"))).toBe(offSentence("a"));
      expect(await t.status("a")).toBe(offSentence("a"));
    });
  });

  it("T-2233 V5 같은 이름의 초안이 있어도 껐다는 답이 먼저다", async () => {
    await withTools(["a"], async (t) => {
      t.put("bundled", "a");
      t.draft("a");
      expect(await rejectionMessage(t.view("a"))).toBe(offSentence("a"));
      expect(await t.status("a")).toBe(offSentence("a"));
    });
  });

  it("T-2233 V6 공용 스킬이 덮었으면 그 본문을 준다", async () => {
    await withTools(["a"], async (t) => {
      t.put("bundled", "a");
      t.put("user", "a", "homepage: x\n");
      expect(String(await t.view("a"))).toContain("a 본문");
    });
  });
});
