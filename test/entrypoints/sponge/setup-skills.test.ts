/**
 * T-2235 E3·E4 — setup lists the bundled skills without a Gateway, from the config file alone.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSetupSkillList } from "../../../src/entrypoints/sponge/commands/setup-skills.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const shipped = fs.readdirSync(path.resolve(import.meta.dirname, "../../../skills")).sort();

describe("T-2235 setup 의 내장 스킬 목록", () => {
  let dir = "";
  let savedDataDir: string | undefined;
  beforeEach(() => {
    dir = makeTempDir("sponge-setup-skills-");
    savedDataDir = process.env["SPONGE_DATA_DIR"];
    process.env["SPONGE_DATA_DIR"] = dir;
  });
  afterEach(() => {
    if (savedDataDir === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = savedDataDir;
    cleanupDir(dir);
  });

  it("T-2235 E3 Gateway 없이 내장 스킬이 모두 나오고 설정이 끈 것만 꺼져 있다", async () => {
    const configPath = path.join(dir, "sponge.config.json");
    fs.writeFileSync(configPath, JSON.stringify({ skills: { disabled: ["weather"] } }));
    const skills = await createSetupSkillList(configPath)();
    expect(skills.map((s) => s.name).sort()).toEqual(shipped);
    expect(skills.filter((s) => !s.enabled).map((s) => s.name)).toEqual(["weather"]);
    expect(fs.readdirSync(dir)).toEqual(["sponge.config.json"]);
  });

  it("T-2235 E4 설정 파일이 없으면 모두 켜져 있고, 읽는 것만으로 파일이 생기지 않는다", async () => {
    const configPath = path.join(dir, "sponge.config.json");
    const skills = await createSetupSkillList(configPath)();
    expect(skills.every((s) => s.enabled)).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
  });
});
