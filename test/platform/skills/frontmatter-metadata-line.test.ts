import { describe, it, expect } from "vitest";
import { extractMetadataLine } from "../../../src/platform/skills/frontmatter.js";

const RUN = `{"sponge": {"run": "curl -sS https://example.com"}}`;

describe("extractMetadataLine (T-1176)", () => {
  it("M1 값을 공백·키 순서까지 그대로 돌려준다", () => {
    expect(extractMetadataLine(`---\nname: a\ndescription: d\nmetadata: ${RUN}\n---\n\n본문\n`)).toBe(RUN);
  });

  it("M2 줄이 없거나 머리말이 없거나 닫히지 않으면 undefined", () => {
    expect(extractMetadataLine("---\nname: a\ndescription: d\n---\n\n본문\n")).toBeUndefined();
    expect(extractMetadataLine("본문만")).toBeUndefined();
    expect(extractMetadataLine("---\nname: a\nmetadata: {}\n")).toBeUndefined();
  });

  it("M3 깨진 값도 정리하지 않고 원문 그대로", () => {
    expect(extractMetadataLine(`---\nname: a\ndescription: d\nmetadata: {"sponge": \n---\n`)).toBe(`{"sponge":`);
  });

  it("M4 머리말 밖의 metadata 줄은 보지 않는다", () => {
    expect(extractMetadataLine("---\nname: a\ndescription: d\n---\n\nmetadata: x\n")).toBeUndefined();
  });

  it("M5 값 안의 ---·백틱·한글을 그대로 둔다", () => {
    const value = `{"sponge": {"run": "echo '---' \`ls\` 한글"}}`;
    expect(extractMetadataLine(`---\nname: a\ndescription: d\nmetadata: ${value}\n---\n`)).toBe(value);
  });
});
