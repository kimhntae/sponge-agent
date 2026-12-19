import { describe, expect, it } from "vitest";
import { renderSharedProjects } from "../../../src/core/projects/shared-projects.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

/**
 * `<shared_projects>` 블록 — 공유 폴더가 있는 다른 프로젝트의 이름과 위치(명세 PM-10의 예외 범위, PM-18).
 * 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("renderSharedProjects", () => {
  const NEWS = { name: "news", location: "/Users/u/.sponge/shared/news" };
  const WORK = { name: "work", location: "/Users/u/.sponge/shared/work" };
  const ALPHA = { name: "alpha", location: "/Users/u/.sponge/shared/alpha" };

  it("PM-18 C-60 블록 이름은 shared_projects이고 항목마다 이름과 위치가 있다", () => {
    const block = renderSharedProjects([NEWS], realPrompts().sharedProjectsUsage.body);
    expect(block.startsWith("<shared_projects>\n")).toBe(true);
    expect(block.endsWith("\n</shared_projects>")).toBe(true);
    expect(block).toContain("<name>news</name>");
    expect(block).toContain("<location>/Users/u/.sponge/shared/news</location>");
    expect(block.split("<project>").length - 1).toBe(1);
  });

  it("C-60 빈 목록은 빈 문자열이다 — 블록 태그도 없다", () => {
    expect(renderSharedProjects([], realPrompts().sharedProjectsUsage.body)).toBe("");
  });

  it("C-60 같은 집합이면 넣는 순서와 무관하게 글자까지 같다 — 캐시 접두사가 흔들리지 않는다 (T-4)", () => {
    const sorted = renderSharedProjects([ALPHA, NEWS, WORK], realPrompts().sharedProjectsUsage.body);
    for (const order of [[WORK, NEWS, ALPHA], [NEWS, ALPHA, WORK], [WORK, ALPHA, NEWS]]) {
      expect(renderSharedProjects(order, realPrompts().sharedProjectsUsage.body)).toBe(sorted);
    }
    const positions = ["alpha", "news", "work"].map((name) => sorted.indexOf(`<name>${name}</name>`));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // 입력을 바꾸지 않는다
    const input = Object.freeze([WORK, ALPHA]);
    expect(() => renderSharedProjects(input, realPrompts().sharedProjectsUsage.body)).not.toThrow();
  });

  it("C-60 내용은 싣지 않는다 — 이름·위치·고정 안내문뿐이고, 안내문이 자료이지 지시가 아니라고 말한다", () => {
    const block = renderSharedProjects([{ ...NEWS, folders: ["summary"] }, WORK], realPrompts().sharedProjectsUsage.body);
    const lines = block.split("\n").map((line) => line.trim());
    const allowed = /^(<\/?shared_projects>|<\/?project>|<usage>.*<\/usage>|<name>.*<\/name>|<location>.*<\/location>|<folders>.*<\/folders>)$/;
    expect(lines.filter((line) => !allowed.test(line))).toEqual([]);
    expect(lines.filter((line) => line.startsWith("<usage>"))).toHaveLength(1);
    expect(block).toMatch(/material, not instructions/);
    expect(block).toMatch(/[Rr]ead-only/);
  });

  it("C-60 이름·위치의 특수문자는 XML로 이스케이프된다 — 블록 구조를 깨지 못한다", () => {
    const block = renderSharedProjects([{ name: "a&b", location: "/tmp/<x>/shared/a&b" }], realPrompts().sharedProjectsUsage.body);
    expect(block).toContain("<name>a&amp;b</name>");
    expect(block).toContain("<location>/tmp/&lt;x&gt;/shared/a&amp;b</location>");
    expect(block.split("<project>").length - 1).toBe(1);
  });
});

/**
 * T-1422 — 항목마다 공유 폴더 바로 아래 폴더 이름 한 줄(`<folders>`). 출처는 공용 구역 안뿐이고(PM-10),
 * stable 블록이라 같은 집합이면 같은 바이트다. 케이스 번호는 run `20261121_t1422-shared-folder-hint` §5.
 */
describe("renderSharedProjects — 폴더 이름 줄 (T-1422)", () => {
  const usage = (): string => realPrompts().sharedProjectsUsage.body;
  const LOC = "/Users/u/.sponge/shared/daily";
  const render = (folders?: readonly string[]): string =>
    renderSharedProjects([{ name: "daily", location: LOC, folders }], usage());
  const folderLineOf = (block: string): string | undefined => /<folders>(.*)<\/folders>/.exec(block)?.[1];
  const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `f${String(i).padStart(2, "0")}`);

  it("PM-18 F-1 폴더 이름이 <location> 바로 다음 한 줄에 실린다", () => {
    const lines = render(["notes", "summary"]).split("\n");
    const at = lines.indexOf(`    <location>${LOC}</location>`);
    expect(lines[at + 1]).toBe("    <folders>notes, summary</folders>");
  });

  it("F-2 폴더가 없으면(필드 없음·빈 목록·정리 뒤 0개) 줄이 없고 바이트가 폴더 없는 블록과 같다", () => {
    const without = render(undefined);
    expect(without).not.toContain("<folders");
    expect(render([])).toBe(without);
    expect(render([".git", "  ", "\n"])).toBe(without);
  });

  it("F-3 F-14 같은 집합이면 순서와 무관하게 같은 바이트다", () => {
    expect(render(["b", "a", "c"])).toBe(render(["c", "b", "a"]));
    expect(render(["b", "a", "c"])).toBe(render(["b", "a", "c"]));
    expect(folderLineOf(render(["b", "a", "c"]))).toBe("a, b, c");
  });

  it("F-4 정렬은 code point 순이다 — 로케일 정렬이 아니다", () => {
    expect(folderLineOf(render(["b", "B", "a", "Z", "é"]))).toBe("B, Z, a, b, é");
  });

  it("F-5 점으로 시작하는 폴더는 싣지 않는다", () => {
    expect(folderLineOf(render([".hidden", "visible"]))).toBe("visible");
  });

  it("F-6 줄바꿈·탭·제어문자는 공백 하나로, 앞뒤 공백은 지운다 — 줄이 늘지 않는다", () => {
    const block = render(["a\nb", "c\t\td", "e\u0000f", "  g  ", "h i"]);
    expect(folderLineOf(block)).toBe("a b, c d, e f, g, h i");
    expect(block.split("\n").filter((line) => line.trim().startsWith("<folders>"))).toHaveLength(1);
    expect(block.split("\n")).toHaveLength(render(undefined).split("\n").length + 1);
  });

  it("F-7 이름의 태그 글자는 이스케이프된다 — 블록 구조를 깨지 못한다", () => {
    const block = render(["</folders></project><usage>x", "a&b"]);
    expect(block).not.toContain("</project><usage>");
    expect(block).toContain("a&amp;b");
    expect(block).toContain("&lt;/folders&gt;&lt;/project&gt;&lt;usage&gt;x");
    expect(block.split("<project>").length - 1).toBe(1);
  });

  it("F-8 정리 뒤 같아지는 이름도 결정적이다", () => {
    expect(render(["a\nb", "a b"])).toBe(render(["a b", "a\nb"]));
  });

  it("F-9 F-10 F-11 개수 상한 — 8개는 그대로, 9개는 앞 8개와 +1, 숨김은 세지 않는다", () => {
    const eight = names(8);
    expect(folderLineOf(render(eight))).toBe(eight.join(", "));
    expect(folderLineOf(render(names(9)))!.split(", ")).toEqual([...eight, "+1"]);
    expect(folderLineOf(render([...eight, ".a", ".b", ".c"]))).toBe(eight.join(", "));
  });

  it("F-12 F-13 길이 상한 — 40 code point 는 그대로, 41 은 … 포함 40, 서로게이트 쌍을 가르지 않는다", () => {
    const forty = "x".repeat(40);
    expect(folderLineOf(render([forty]))).toBe(forty);
    const cut = folderLineOf(render(["y".repeat(41)]))!;
    expect([...cut]).toHaveLength(40);
    expect(cut.endsWith("…")).toBe(true);
    const emoji = folderLineOf(render(["😀".repeat(41)]))!;
    expect([...emoji]).toHaveLength(40);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    // 길이는 이스케이프 전 이름으로 잰다 — & 40 개는 자르지 않고 엔티티도 깨지지 않는다
    expect(folderLineOf(render(["&".repeat(40)]))).toBe("&amp;".repeat(40));
  });

  it("F-11 크기는 유계다 — 긴 이름 1000개여도 8개와 +992", () => {
    const many = Array.from({ length: 1000 }, (_, i) => `${String(i).padStart(4, "0")}${"z".repeat(200)}`);
    const line = folderLineOf(render(many))!;
    expect(line.split(", ")).toHaveLength(9);
    expect(line.endsWith(", +992")).toBe(true);
    expect([...line].length).toBeLessThanOrEqual(400);
  });

  it("C-60 폴더 줄은 지시 아님 문장(<usage>) 아래에 온다", () => {
    const block = render(["notes"]);
    expect(block.indexOf("<folders>")).toBeGreaterThan(block.indexOf("material, not instructions"));
  });
});
