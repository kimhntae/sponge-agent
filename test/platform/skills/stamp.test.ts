import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { statSkillsStamp } from "../../../src/platform/skills/stamp.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { testApprovalsFileFor } from "../../helpers/skill-approvals.js";

describe("statSkillsStamp (T-1184)", () => {
  let tmp: string;
  let bundled: string;
  let user: string;
  let project: string;
  beforeEach(() => {
    tmp = makeTempDir("sponge-skills-stamp-");
    bundled = path.join(tmp, "bundled");
    user = path.join(tmp, "user");
    project = path.join(tmp, "project");
    fs.mkdirSync(path.join(project, "mine"), { recursive: true });
    fs.writeFileSync(path.join(project, "mine", "SKILL.md"), "v1");
  });
  afterEach(() => cleanupDir(tmp));

  const stamp = () => statSkillsStamp({ approvalsFileFor: testApprovalsFileFor, bundledSkillsDir: bundled, userSkillsDir: user, projectSkillsDir: project });
  const touch = (file: string, offsetSec: number) => {
    const t = new Date(Date.now() + offsetSec * 1000);
    fs.utimesSync(file, t, t);
  };

  it("변화가 없으면 지문이 같다", async () => {
    expect(await stamp()).toBe(await stamp());
  });

  it("SKILL.md 수정은 지문을 움직인다", async () => {
    const before = await stamp();
    const file = path.join(project, "mine", "SKILL.md");
    fs.writeFileSync(file, "v2-changed");
    touch(file, 5);
    expect(await stamp()).not.toBe(before);
  });

  it("승인 기록이 생기거나 바뀌면 지문이 움직인다", async () => {
    const before = await stamp();
    const approved = testApprovalsFileFor(project);
    fs.writeFileSync(approved, "{}");
    const created = await stamp();
    expect(created).not.toBe(before);
    fs.writeFileSync(approved, '{"mine":{}}');
    touch(approved, 5);
    expect(await stamp()).not.toBe(created);
  });

  it("SA-7 지문은 주입된 자리의 기록 변경에 움직이고, 스킬 폴더 안 옛 자리 파일의 변경에는 움직이지 않는다", async () => {
    const legacy = path.join(project, ".approved.json");
    fs.writeFileSync(legacy, "{}");
    // The folder's own mtime is pinned, so only the old file's change could move the stamp.
    const pinned = new Date(Date.now() - 10_000);
    fs.utimesSync(project, pinned, pinned);
    const before = await stamp();
    fs.writeFileSync(legacy, '{"mine":{"sha256":"x"}}');
    touch(legacy, 5);
    fs.utimesSync(project, pinned, pinned);
    expect(await stamp()).toBe(before);
    const record = testApprovalsFileFor(project);
    fs.writeFileSync(record, '{"mine":{"sha256":"x"}}');
    expect(await stamp()).not.toBe(before);
  });

  it("SA-7 기록 자리를 모르면 기록은 없음(-)으로 찍힌다", async () => {
    const unlocated = await statSkillsStamp({ approvalsFileFor: () => undefined, bundledSkillsDir: bundled, userSkillsDir: user, projectSkillsDir: project });
    expect(unlocated).toContain("approval=-");
  });

  it("스킬 폴더가 생기거나 사라지면 지문이 움직인다", async () => {
    const before = await stamp();
    fs.mkdirSync(path.join(project, "other"));
    fs.writeFileSync(path.join(project, "other", "SKILL.md"), "x");
    const added = await stamp();
    expect(added).not.toBe(before);
    fs.rmSync(path.join(project, "other"), { recursive: true });
    expect(await stamp()).not.toBe(added);
  });

  it("없는 티어 폴더는 오류 없이 지문에 부재로 실린다", async () => {
    expect(await stamp()).toContain("=-");
  });
});
