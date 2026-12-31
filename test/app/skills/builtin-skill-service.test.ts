/**
 * 내장 스킬의 상태 목록과 켜고 끄기 (T-2233, design 20261224_skill-toggle D6 · §5 A1~A5).
 * 실제 로더와 실제 설정 파일로 본다 — 목록이 모델이 보는 판정과 같은 파일을 읽는지가 요점이다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkillViewTool } from "../../../src/adapters/tools/skills/skill-view-tool.js";
import { BuiltinSkillService } from "../../../src/app/skills/builtin-skill-service.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { createDisabledSkillsSource, saveSkillEnabled } from "../../../src/platform/config/skill-switches.js";
import { SkillLoader } from "../../../src/platform/skills/loader.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { toolRegistryForTest } from "../../helpers/test-tool-registry.js";

const SESSION = "project:alpha:cli:main";
let dir: string;
let configPath: string;
beforeEach(() => {
  dir = makeTempDir("sponge-builtin-skills-");
  configPath = path.join(dir, "sponge.config.json");
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupDir(dir);
});

type Requires = { bins?: string[]; env?: string[] };
function put(tier: "bundled" | "user" | "project", name: string, requires?: Requires): void {
  const folder = path.join(dir, tier, name);
  fs.mkdirSync(folder, { recursive: true });
  const metadata = requires ? `metadata: ${JSON.stringify({ sponge: { requires } })}\n` : "";
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} 설명\n${metadata}---\n\n본문\n`);
  if (tier === "project") {
    fs.writeFileSync(testApprovalsFileFor(path.join(dir, "project")), JSON.stringify({ [name]: { approvedAt: "2026-11-09T00:00:00.000Z" } }));
  }
}

function service() {
  const disabledSkills = createDisabledSkillsSource({ configPath });
  const loader = new SkillLoader({
    approvalsFileFor: testApprovalsFileFor,
    bundledSkillsDir: path.join(dir, "bundled"),
    userSkillsDir: path.join(dir, "user"),
    disabledSkills,
  });
  return new BuiltinSkillService({
    loader,
    skillsRootFor: () => path.join(dir, "project"),
    disabledSkills,
    saveEnabled: (name, enabled) => saveSkillEnabled(configPath, name, enabled),
  });
}
const turnOff = (...names: string[]) => fs.writeFileSync(configPath, JSON.stringify({ skills: { disabled: names } }));
const raw = () => (fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf-8") : undefined);

describe("BuiltinSkillService.list", () => {
  it("T-2233 A1 상태와 무관하게 내장 전부가 나오고 빠진 것의 이름만 싣는다", async () => {
    vi.stubEnv("T2233_PRESENT", "secret-value-t2233");
    put("bundled", "ok", { env: ["T2233_PRESENT"] });
    put("bundled", "off");
    put("bundled", "no-bin", { bins: ["t2233-no-such-bin"] });
    put("bundled", "no-env", { env: ["T2233_ABSENT", "T2233_PRESENT"] });
    put("user", "mine");
    turnOff("off");
    const list = await service().list(SESSION);
    const base = { missingBins: [], missingEnvs: [] };
    expect([...list].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { ...base, name: "no-bin", description: "no-bin 설명", enabled: true, missingBins: ["t2233-no-such-bin"] },
      { ...base, name: "no-env", description: "no-env 설명", enabled: true, missingEnvs: ["T2233_ABSENT"] },
      { ...base, name: "off", description: "off 설명", enabled: false },
      { ...base, name: "ok", description: "ok 설명", enabled: true },
    ]);
    expect(JSON.stringify(list)).not.toContain("secret-value-t2233");
  });

  it.each(["project", "user"] as const)("T-2233 A2 %s 스킬이 덮으면 그 층을 알린다", async (tier) => {
    put("bundled", "a");
    put("bundled", "b");
    put(tier, "a");
    const list = await service().list(SESSION);
    expect(list.find((s) => s.name === "a")?.shadowedBy).toBe(tier);
    expect(list.find((s) => s.name === "b")).not.toHaveProperty("shadowedBy");
  });
});

describe("BuiltinSkillService.setEnabled", () => {
  it("T-2233 A3 두 번 끄면 둘째는 바뀐 것이 없다고 답하고 파일을 다시 쓰지 않는다", async () => {
    put("bundled", "weather");
    const s = service();
    expect(await s.setEnabled(SESSION, "weather", false)).toMatchObject({ ok: true, value: { name: "weather", enabled: false, changed: true } });
    const past = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(configPath, past, past);
    expect(await s.setEnabled(SESSION, "weather", false)).toMatchObject({ ok: true, value: { enabled: false, changed: false } });
    expect(fs.statSync(configPath).mtimeMs).toBe(past.getTime());
    expect(await s.setEnabled(SESSION, "weather", true)).toMatchObject({ ok: true, value: { enabled: true, changed: true } });
  });

  it("T-2233 A4 내장이 아닌 이름은 거부하고 파일을 만들지 않는다", async () => {
    put("bundled", "weather");
    put("user", "mine");
    for (const name of ["mine", "없는이름"]) {
      expect(await service().setEnabled(SESSION, name, false)).toEqual({ ok: false, error: { kind: "not_builtin" } });
    }
    expect(raw()).toBeUndefined();
  });

  it("T-2233 A5 목록에 적힌 모르는 이름은 켤 수 있고, 안 적힌 이름은 거부한다", async () => {
    put("bundled", "weather");
    turnOff("미래스킬", "weather");
    expect(await service().setEnabled(SESSION, "미래스킬", true)).toEqual({ ok: true, value: { name: "미래스킬", enabled: true, changed: true } });
    expect(JSON.parse(raw()!)).toEqual({ skills: { disabled: ["weather"] } });
    expect(await service().setEnabled(SESSION, "모르는이름", true)).toEqual({ ok: false, error: { kind: "not_builtin" } });
  });
});

describe("BuiltinSkillService.isTurnedOff", () => {
  const ALPHA = SESSION;
  const BETA = "project:beta:cli:main";
  /** `isTurnedOff` 의 답과, 같은 폴더를 보는 `skill_view` 가 꺼짐 문장으로 답하는지를 함께 낸다. */
  async function verdicts(name: string, sessionKey = ALPHA): Promise<{ command: boolean; tool: boolean }> {
    const disabledSkills = createDisabledSkillsSource({ configPath });
    const loader = new SkillLoader({
      approvalsFileFor: testApprovalsFileFor,
      bundledSkillsDir: path.join(dir, "bundled"),
      userSkillsDir: path.join(dir, "user"),
      disabledSkills,
    });
    const skillsRootFor = (key: string) => path.join(dir, key === ALPHA ? "project" : "beta");
    const admin = new BuiltinSkillService({ loader, skillsRootFor, disabledSkills, saveEnabled: (n, on) => saveSkillEnabled(configPath, n, on) });
    const tools = toolRegistryForTest([createSkillViewTool(loader, skillsRootFor(sessionKey))]);
    const answer = await tools.executeTool("skill_view", { name }, new AbortController().signal).then(String, (error: Error) => error.message);
    return {
      command: await admin.isTurnedOff(sessionKey, name),
      tool: answer.includes(fillTemplate(MODEL_COPY.results.skillSwitch.turnedOff, { name })),
    };
  }
  const both = (value: boolean) => ({ command: value, tool: value });

  it("T-2233 N4 꺼진 내장만 참이고, 답은 skill_view 의 꺼짐 답과 늘 같다", async () => {
    put("bundled", "off");
    put("bundled", "off-unmet", { bins: ["t2233-no-such-bin"] });
    put("bundled", "on");
    put("bundled", "on-unmet", { bins: ["t2233-no-such-bin"] });
    put("bundled", "covered");
    put("user", "covered");
    turnOff("off", "off-unmet", "covered");
    expect(await verdicts("off")).toEqual(both(true));
    expect(await verdicts("off-unmet")).toEqual(both(true));
    for (const name of ["on", "on-unmet", "ghost", "covered"]) expect(await verdicts(name), name).toEqual(both(false));
  });

  it("T-2233 N4 프로젝트의 승인된 스킬이 덮으면 그 프로젝트에서만 거짓이다", async () => {
    put("bundled", "weather");
    put("project", "weather");
    turnOff("weather");
    expect(await verdicts("weather", ALPHA)).toEqual(both(false));
    expect(await verdicts("weather", BETA)).toEqual(both(true));
  });
});

describe("BuiltinSkillService.unused (T-2388)", () => {
  it("B1 끈 내장·미충족 내장은 폴더와 상태를 답하고, 빠진 것은 이름만 싣는다", async () => {
    put("bundled", "off");
    put("bundled", "unmet", { bins: ["t2388-no-such-bin"], env: ["T2388_ABSENT"] });
    turnOff("off");
    const s = service();
    expect(await s.unused(SESSION, "off")).toEqual({
      dirPath: path.join(dir, "bundled", "off"),
      tier: "bundled",
      state: { enabled: false, missingBins: [], missingEnvs: [] },
    });
    expect(await s.unused(SESSION, "unmet")).toEqual({
      dirPath: path.join(dir, "bundled", "unmet"),
      tier: "bundled",
      state: { enabled: true, missingBins: ["t2388-no-such-bin"], missingEnvs: ["T2388_ABSENT"] },
    });
  });

  it("B2 쓰이는 내장·공용 이름·없는 이름·다른 층이 덮은 미충족 내장은 답이 없다", async () => {
    put("bundled", "used");
    put("user", "shared-only");
    put("bundled", "covered", { bins: ["t2388-no-such-bin"] });
    put("user", "covered");
    const s = service();
    for (const name of ["used", "shared-only", "ghost", "covered"]) {
      expect(await s.unused(SESSION, name)).toBeUndefined();
    }
  });
});

describe("조건이 안 맞는 스킬에 가려진 내장 스킬 (T-2389)", () => {
  const LACKING = { bins: ["t2389-no-such-bin"], env: ["T2389_ABSENT", "T2389_PRESENT"] };
  const UNMET = { missingBins: ["t2389-no-such-bin"], missingEnvs: ["T2389_ABSENT"] };
  const itemA = async () => (await service().list(SESSION)).find((s) => s.name === "a");
  beforeEach(() => vi.stubEnv("T2389_PRESENT", "secret-value-t2389"));

  it.each(["project", "user"] as const)("A1·A2 가린 %s 스킬이 못 갖춘 것을 이름만 싣는다", async (tier) => {
    put("bundled", "a");
    put(tier, "a", LACKING);
    const found = await itemA();
    expect(found).toMatchObject({ shadowedBy: tier, missingBins: [], missingEnvs: [] });
    expect(found?.shadowUnmet).toEqual(UNMET);
    expect(JSON.stringify(found)).not.toContain("secret-value-t2389");
  });

  it.each([undefined, { bins: ["t2389-no-such-bin"] }])("A3 가린 스킬이 쓰이면 칸이 없다 (내장 조건 %j)", async (requires) => {
    put("bundled", "a", requires);
    put("bundled", "b");
    put("user", "a", { env: ["T2389_PRESENT"] });
    const found = await itemA();
    expect(found?.shadowedBy).toBe("user");
    expect(found).not.toHaveProperty("shadowUnmet");
    const other = (await service().list(SESSION)).find((s) => s.name === "b");
    expect(other).not.toHaveProperty("shadowedBy");
    expect(other).not.toHaveProperty("shadowUnmet");
  });

  it("A4 공용과 프로젝트가 둘 다 있으면 이긴 층만 본다", async () => {
    put("bundled", "a");
    put("user", "a");
    put("project", "a", LACKING);
    expect(await itemA()).toMatchObject({ shadowedBy: "project", shadowUnmet: UNMET });
    put("user", "a", LACKING);
    put("project", "a");
    const found = await itemA();
    expect(found?.shadowedBy).toBe("project");
    expect(found).not.toHaveProperty("shadowUnmet");
  });

  it("A5 켜고 끈 답에도 실린다", async () => {
    put("bundled", "a");
    put("user", "a", LACKING);
    for (const enabled of [false, true]) {
      expect(await service().setEnabled(SESSION, "a", enabled)).toMatchObject({
        ok: true, value: { enabled, changed: true, shadowedBy: "user", shadowUnmet: UNMET },
      });
    }
  });

  it("B1 unused 는 켜짐과 무관하게 가린 공용 스킬의 폴더와 그 스킬이 못 갖춘 것을 답한다", async () => {
    put("bundled", "a");
    put("user", "a", LACKING);
    const want = { dirPath: path.join(dir, "user", "a"), tier: "user", state: { enabled: true, ...UNMET } };
    expect(await service().unused(SESSION, "a")).toEqual(want);
    turnOff("a");
    expect(await service().unused(SESSION, "a")).toEqual(want);
  });

  it("B2 프로젝트 스킬이 가렸으면 unused 는 답이 없다", async () => {
    put("bundled", "a");
    put("project", "a", LACKING);
    expect(await service().unused(SESSION, "a")).toBeUndefined();
  });

  it("B3 가린 공용 스킬이 쓰이거나 내장에 없는 이름이면 unused 는 답이 없다", async () => {
    put("bundled", "unmet", LACKING);
    put("user", "unmet");
    put("user", "shared-only", LACKING);
    for (const name of ["unmet", "shared-only"]) expect(await service().unused(SESSION, name), name).toBeUndefined();
  });
});
