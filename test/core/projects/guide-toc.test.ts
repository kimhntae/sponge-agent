import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseGuideIndex, renderGuideIndex } from "../../../src/core/projects/guide-toc.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const GUIDE_DIR = fileURLToPath(new URL("../../../docs/ko", import.meta.url));
const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe("parseGuideIndex", () => {
  const README = [
    "# 가이드",
    "",
    "## Contents",
    "",
    "| 문서 | 내용 |",
    "|------|------|",
    "| [01-installation.md](01-installation.md) | 설치, 빌드, 환경 변수 |",
    "| [gateway-rpc.md](gateway-rpc.md) | 부록: RPC |",
    "",
    "## 빠른 시작",
  ].join("\n");

  it("T2 실제 README와 같은 꼴의 표에서 파일 이름 → 설명을 읽는다", () => {
    const index = parseGuideIndex(README);
    expect(index.get("01-installation.md")).toBe("설치, 빌드, 환경 변수");
    expect(index.get("gateway-rpc.md")).toBe("부록: RPC");
    expect(index.size).toBe(2);
  });

  it.each([
    ["구분선이 짧다", "## Contents\n|문서|내용|\n|---|---|\n| [a.md](a.md) | 설명 `x` — (괄호) |"],
    ["셀 앞뒤 공백이 없다", "## Contents\n|문서|내용|\n|---|---|\n|[a.md](a.md)|설명 `x` — (괄호)|"],
    ["첫 칸이 파일 이름만이다", "## Contents\n| 문서 | 내용 |\n|:--|--:|\n| a.md | 설명 `x` — (괄호) |"],
    ["CRLF 줄바꿈이다", "## Contents\r\n| 문서 | 내용 |\r\n|---|---|\r\n| [a.md](a.md) | 설명 `x` — (괄호) |\r\n"],
  ])("T3 표의 변형(%s)에도 같은 결과다", (_label, readme) => {
    expect([...parseGuideIndex(readme)]).toEqual([["a.md", "설명 `x` — (괄호)"]]);
  });

  it("T3 '목차' 밖의 다른 표의 행은 섞이지 않는다", () => {
    const readme = [
      "## 환경",
      "| 파일 | 뜻 |",
      "|---|---|",
      "| [other.md](other.md) | 다른 표 |",
      "## Contents",
      "| 문서 | 내용 |",
      "|---|---|",
      "| [a.md](a.md) | 설명 |",
      "## 뒤의 절",
      "| [late.md](late.md) | 뒤의 표 |",
    ].join("\n");
    expect([...parseGuideIndex(readme).keys()]).toEqual(["a.md"]);
  });

  it("G1 G3 목차 제목은 Contents 다 — 옛 한글 제목(목차) 아래의 표는 읽지 않는다", () => {
    const table = "| Doc | About |\n|---|---|\n| [a.md](a.md) | first |";
    expect([...parseGuideIndex(`## Contents\n${table}`)]).toEqual([["a.md", "first"]]);
    expect(parseGuideIndex(`## 목차\n${table}`).size).toBe(0);
  });

  it("표가 없거나 빈 글이면 빈 맵이다 — 던지지 않는다", () => {
    expect(parseGuideIndex("").size).toBe(0);
    expect(parseGuideIndex("# 가이드\n\n## Contents\n\n표가 없다").size).toBe(0);
    expect(parseGuideIndex("| [a.md](a.md) | 목차 헤딩이 없다 |").size).toBe(0);
  });

  it("T4 실제 docs/ko/README.md — 폴더의 문서 전부에 설명이 있다", () => {
    const index = parseGuideIndex(fs.readFileSync(path.join(GUIDE_DIR, "README.md"), "utf-8"));
    const docs = fs.readdirSync(GUIDE_DIR).filter((name) => name.endsWith(".md") && name !== "README.md");
    expect(docs.length).toBeGreaterThanOrEqual(11);
    for (const doc of docs) expect(index.get(doc)?.length ?? 0, doc).toBeGreaterThan(0);
    expect(index.get("gateway-rpc.md")?.startsWith("부록")).toBe(true);
  });

  it("G2 G4 실제 README 의 목차 제목은 `## Contents` 한 줄이고, 표의 항목 수가 폴더의 문서 수와 같다", () => {
    const readme = fs.readFileSync(path.join(GUIDE_DIR, "README.md"), "utf-8");
    expect(readme.split("\n").filter((line) => line === "## Contents")).toHaveLength(1);
    expect(readme.split("\n").filter((line) => /^#+\s+목차/.test(line))).toEqual([]);
    const docs = fs.readdirSync(GUIDE_DIR).filter((name) => name.endsWith(".md") && name !== "README.md");
    expect([...parseGuideIndex(readme).keys()].sort()).toEqual(docs.sort());
  });
});

describe("renderGuideIndex", () => {
  const INDEX = "/opt/sponge/docs/ko/README.md";

  it("T5 블록 하나에 usage 하나, index 하나 — 문서별 location 은 없다", () => {
    const block = renderGuideIndex(INDEX, realPrompts().guideUsage.body);
    expect(block.startsWith("<sponge_guide>\n")).toBe(true);
    expect(block.endsWith("\n</sponge_guide>")).toBe(true);
    expect(count(block, "<usage>")).toBe(1);
    expect(count(block, "<index>")).toBe(1);
    expect(count(block, "<location>")).toBe(0);
    expect(block).toContain(`<index>${INDEX}</index>`);
  });

  it("G5 usage 는 영어다", () => {
    const block = renderGuideIndex(INDEX, realPrompts().guideUsage.body);
    const usage = /<usage>(.*?)<\/usage>/s.exec(block)?.[1] ?? "";
    expect(usage.length).toBeGreaterThan(20);
    expect(usage).not.toMatch(/[가-힣]/);
  });

  it("T6 경로의 태그 흉내는 블록 밖으로 새지 않는다", () => {
    const block = renderGuideIndex("/a/<script>&</sponge_guide>/README.md", "use it");
    expect(block).not.toContain("<script>");
    expect(count(block, "</sponge_guide>")).toBe(1);
    expect(block).toContain("&amp;");
  });

  it("T8 같은 입력은 글자까지 같은 문자열이다", () => {
    const usage = realPrompts().guideUsage.body;
    expect(renderGuideIndex(INDEX, usage)).toBe(renderGuideIndex(INDEX, usage));
  });
});
