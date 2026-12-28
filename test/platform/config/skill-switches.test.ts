/**
 * 내장 스킬 켜고 끄기의 설정 읽기·쓰기 (T-2233, design 20261224_skill-toggle D1·D3·D10 · §5 C3~C8·S1~S7).
 * 임시 폴더의 실제 파일로 본다 — 실행 중에 파일이 밖에서 바뀌는 것이 이 모듈이 다루는 상황이다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveDefaultModel } from "../../../src/platform/config/model-config.js";
import {
  createDisabledSkillsSource,
  saveSkillEnabled,
  withSkillEnabled,
} from "../../../src/platform/config/skill-switches.js";
import { saveWizardConfig } from "../../../src/platform/config/wizard-config-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = makeTempDir("sponge-skill-switches-");
  file = path.join(dir, "sponge.config.json");
});
afterEach(() => cleanupDir(dir));

const write = (config: unknown): void => fs.writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config));
const onDisk = (): unknown => JSON.parse(fs.readFileSync(file, "utf-8"));
const off = (...names: unknown[]) => ({ skills: { disabled: names } });

describe("withSkillEnabled · saveSkillEnabled", () => {
  it("T-2233 C3 끄고 다시 켜면 처음과 같다 — 모르는 이름과 형제 키는 남고 입력은 변하지 않는다", () => {
    const first = { x: 1, skills: { other: 2, disabled: ["미래스킬"] } };
    const before = structuredClone(first);
    const turnedOff = withSkillEnabled(first, "weather", false);
    expect(turnedOff).toEqual({ x: 1, skills: { other: 2, disabled: ["미래스킬", "weather"] } });
    expect(withSkillEnabled(turnedOff, "weather", true)).toEqual(before);
    expect(first).toEqual(before);
  });

  it("T-2233 C4 바뀌는 것이 없으면 받은 객체 그대로이고 파일을 쓰지 않는다", async () => {
    const config = off("weather");
    expect(withSkillEnabled(config, "weather", false)).toBe(config);
    expect(withSkillEnabled(config, "github", true)).toBe(config);

    expect(await saveSkillEnabled(file, "github", true)).toEqual({ changed: false });
    expect(fs.existsSync(file)).toBe(false);

    write(config);
    const past = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(file, past, past);
    const raw = fs.readFileSync(file, "utf-8");
    expect(await saveSkillEnabled(file, "weather", false)).toEqual({ changed: false });
    expect(fs.readFileSync(file, "utf-8")).toBe(raw);
    expect(fs.statSync(file).mtimeMs).toBe(past.getTime());
  });

  it("T-2233 C5 마지막 이름을 켜면 disabled 키가 없어지고 형제 키는 남는다", () => {
    expect(withSkillEnabled({ skills: { other: 2, disabled: ["weather"] } }, "weather", true)).toEqual({ skills: { other: 2 } });
    expect(withSkillEnabled({ x: 1, ...off("weather") }, "weather", true)).toEqual({ x: 1 });
  });

  it("T-2233 C6 겹친 끄기와 기본 모델 저장이 모두 남는다", async () => {
    const names = ["weather", "github", "notion", "obsidian", "web-access"];
    await Promise.all([...names.map((name) => saveSkillEnabled(file, name, false)), saveDefaultModel(file, "p1")]);
    const saved = onDisk() as { defaultModel: string; skills: { disabled: string[] } };
    expect([...saved.skills.disabled].sort()).toEqual([...names].sort());
    expect(saved.defaultModel).toBe("p1");
  });

  it("T-2233 C7 셋업을 다시 저장해도 끈 목록이 남는다", async () => {
    write({ version: 1, ...off("weather") });
    await saveWizardConfig(file, { version: 1, providers: {}, defaultModel: "claude-sonnet-5", channels: { cli: { enabled: true } } });
    expect((onDisk() as { skills: unknown }).skills).toEqual({ disabled: ["weather"] });
  });

  it("T-2233 C8 틀린 항목은 쓸 때 빠지고 이름과 형제 키는 남는다", () => {
    expect(withSkillEnabled({ skills: { other: 2, disabled: ["weather", 7, null] } }, "github", false)).toEqual({
      skills: { other: 2, disabled: ["weather", "github"] },
    });
    expect(withSkillEnabled({ skills: { other: 2, disabled: "weather" } }, "github", false)).toEqual({
      skills: { other: 2, disabled: ["github"] },
    });
  });
});

describe("createDisabledSkillsSource", () => {
  function source() {
    const logger = new InMemoryStructuredLogger();
    const read = createDisabledSkillsSource({ configPath: file, logger });
    return {
      names: async () => [...(await read())].sort(),
      warnings: () => logger.snapshot().filter((entry) => entry.level === "warn").length,
    };
  }

  it("T-2233 S1 부를 때마다 파일을 다시 읽는다 — 파일이 없으면 빈 목록이고 경고도 없다", async () => {
    const s = source();
    expect(await s.names()).toEqual([]);
    write(off("weather"));
    expect(await s.names()).toEqual(["weather"]);
    write(off("github"));
    expect(await s.names()).toEqual(["github"]);
    expect(s.warnings()).toBe(0);
  });

  it("T-2233 S2 S3 깨지면 마지막 목록을 지키고 깨질 때마다 한 번만 경고한다", async () => {
    const s = source();
    write(off("weather"));
    await s.names();
    write("{ 깨짐");
    for (let i = 0; i < 3; i++) expect(await s.names()).toEqual(["weather"]);
    expect(s.warnings()).toBe(1);

    write(off("github"));
    expect(await s.names()).toEqual(["github"]);
    write("{ 또 깨짐");
    expect(await s.names()).toEqual(["github"]);
    expect(s.warnings()).toBe(2);
  });

  it("T-2233 S4 파일 자리가 폴더로 바뀌어도 마지막 목록을 지킨다", async () => {
    const s = source();
    write(off("weather"));
    await s.names();
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(await s.names()).toEqual(["weather"]);
    expect(s.warnings()).toBe(1);
  });

  it("T-2233 S5 문자열이 아닌 항목은 빼고 경고는 한 번", async () => {
    const s = source();
    write(off("weather", 7));
    expect(await s.names()).toEqual(["weather"]);
    expect(await s.names()).toEqual(["weather"]);
    expect(s.warnings()).toBe(1);
  });

  it("T-2233 S6 실행 중 파일이 없어지면 빈 목록이다", async () => {
    const s = source();
    write(off("weather"));
    await s.names();
    fs.rmSync(file);
    expect(await s.names()).toEqual([]);
    write(off("github"));
    expect(await s.names()).toEqual(["github"]);
    expect(s.warnings()).toBe(0);
  });

  it("T-2233 S7 disabled 가 배열이 아니면 마지막 목록을 지킨다", async () => {
    const s = source();
    write(off("weather"));
    await s.names();
    write({ skills: { disabled: "github" } });
    for (let i = 0; i < 3; i++) expect(await s.names()).toEqual(["weather"]);
    expect(s.warnings()).toBe(1);
  });
});
