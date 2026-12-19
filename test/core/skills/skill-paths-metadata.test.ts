import { describe, it, expect } from "vitest";
import { renderSkillFile } from "../../../src/core/skills/skill-paths.js";
import { parseFrontmatter } from "../../../src/platform/skills/frontmatter.js";

describe("renderSkillFile — metadata 줄 (T-1176)", () => {
  const base = { name: "n", description: "d", body: "본문" };

  it("R1 metadata 인자가 없으면 출력이 이전과 같다", () => {
    expect(renderSkillFile(base)).toBe("---\nname: n\ndescription: d\n---\n\n본문\n");
  });

  it("R2 인자가 있으면 description 다음 줄에 한 줄로 들어가고 다시 읽힌다", () => {
    const value = `{"sponge": {"requires": {"bins": ["curl"]}}}`;
    const out = renderSkillFile({ ...base, metadata: value });
    expect(out).toBe(`---\nname: n\ndescription: d\nmetadata: ${value}\n---\n\n본문\n`);
    const parsed = parseFrontmatter(out);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value.metadata.sponge?.requires?.bins).toEqual(["curl"]);
  });
});
