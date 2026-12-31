/**
 * 도구 표시 라벨 — 허용 목록·경로 축약·마스킹·길이 (design §5 W2·W3·W4,
 * run `20260929_telegram-tool-preview`, 현재 동작 `telegram` 서브시스템).
 */
import { describe, it, expect } from "vitest";
import { toolDisplayLabel as L } from "../../../src/core/tools/tool-display-label.js";

const R = "/home/u/proj";

describe("toolDisplayLabel — args 가드 (T-555 D4)", () => {
  it("T555-D4-01 추출기 있는 도구에 객체 args 면 추출 라벨", () => {
    expect(L("web_search", { query: "q" })).toBe('web_search("q")');
  });

  it("T555-D4-02 args 가 배열·null·문자열이면 추출하지 않고 이름만", () => {
    for (const args of [["q"], null, "q"]) {
      expect(L("web_search", args), JSON.stringify(args)).toBe("web_search");
    }
  });
});

describe("toolDisplayLabel — 허용 목록 (W2)", () => {
  it("web_search는 검색어를 따옴표로", () => {
    expect(L("web_search", { query: "서울 날씨" })).toBe('web_search("서울 날씨")');
  });

  it("bash는 프로그램명(첫 단어)만 — 인자·헤더 미노출", () => {
    const label = L("bash", { command: "git push origin main -H 'Authorization: Bearer x'" });
    expect(label).toBe("bash(git …)");
    for (const hidden of ["push", "origin", "Authorization"]) expect(label).not.toContain(hidden);
    expect(L("bash", { command: "ls" })).toBe("bash(ls)");
  });

  it("web_fetch는 호스트만 — 경로·쿼리·스킴 미노출", () => {
    const label = L("web_fetch", { url: "https://example.com/a/b?token=t1" });
    expect(label).toContain("example.com");
    for (const hidden of ["/a", "token", "https"]) expect(label).not.toContain(hidden);
    expect(L("web_fetch", { url: "not a url" })).toBe("web_fetch");
  });

  it("skill_view·skill_status는 이름 — skill_run 은 허용 목록에서 빠져 이름만 (T-1179)", () => {
    expect(L("skill_run", { skill: "github", command: "rm -rf /" })).toBe("skill_run");
    expect(L("skill_view", { name: "web-search" })).toContain("web-search");
    expect(L("skill_status", { name: "web-search" })).toContain("web-search");
  });

  it("glob·grep은 패턴", () => {
    expect(L("glob", { pattern: "**/*.ts" })).toContain("**/*.ts");
    expect(L("grep", { pattern: "TODO" })).toContain("TODO");
  });

  it("파일 도구 4종은 path (D6 규칙)", () => {
    for (const tool of ["read_file", "write_file", "edit_file", "delete_file"]) {
      expect(L(tool, { path: `${R}/docs/a.md` }, { workspaceRoot: R })).toBe(`${tool}(docs/a.md)`);
    }
  });

  it("move_file 은 from → to (T-1771)", () => {
    expect(L("move_file", { from: `${R}/archive/a.md`, to: `${R}/docs/a.md` }, { workspaceRoot: R })).toBe(
      "move_file(archive/a.md → docs/a.md)",
    );
    expect(L("move_file", { from: `${R}/archive/a.md` }, { workspaceRoot: R })).toBe("move_file");
  });

  it("목록 밖 도구는 이름만", () => {
    expect(L("cron_create", { prompt: "p" })).toBe("cron_create");
    expect(L("unknown_x", { query: "q" })).toBe("unknown_x");
    expect(L("skill_create", { name: "x" })).toBe("skill_create");
  });

  it("필드 타입 불일치·누락·인자 아님은 이름만", () => {
    expect(L("web_search", { query: 42 })).toBe("web_search");
    expect(L("web_search", {})).toBe("web_search");
    expect(L("web_search", { query: "   " })).toBe("web_search");
    expect(L("web_search", null)).toBe("web_search");
    expect(L("web_search", "query")).toBe("web_search");
  });
});

describe("toolDisplayLabel — 경로 (W3)", () => {
  // 기본 매개변수를 쓰지 않는다 — `undefined`를 넘기면 기본값으로 바뀌어 "루트 미주입"을 못 친다.
  const read = (p: string, root: string | undefined) => L("read_file", { path: p }, { workspaceRoot: root });

  it("루트 안의 절대·상대 경로는 루트 기준 상대경로", () => {
    for (const p of [`${R}/docs/todo.md`, "docs/todo.md"]) {
      const label = read(p, R);
      expect(label).toContain("docs/todo.md");
      expect(label).not.toContain("/home/u");
    }
  });

  it("루트 밖·.. 탈출·접두 함정·루트 미주입 절대경로는 파일명만", () => {
    const cases: Array<[string, string | undefined]> = [
      ["/etc/secret/todo.md", R],
      ["../other/todo.md", R],
      [`${R}/../other/todo.md`, R],
      ["/home/u/proj2/todo.md", R],
      [`${R}/docs/todo.md`, undefined],
    ];
    for (const [p, root] of cases) {
      const label = read(p, root);
      expect(label).toContain("…/todo.md");
      for (const hidden of ["/etc", "secret", "other", "proj2", "/home"]) expect(label).not.toContain(hidden);
    }
  });
});

describe("toolDisplayLabel — 정리·마스킹·길이 (W4)", () => {
  it("줄바꿈·연속 공백은 한 칸", () => {
    const label = L("web_search", { query: "a\nb   c" });
    expect(label).toContain("a b c");
    expect(label).not.toMatch(/\n| {2}/);
  });

  it("40자 상한 — 넘으면 …로 끝난다", () => {
    const label = L("web_search", { query: "x".repeat(100) });
    expect(label.length).toBeLessThanOrEqual(40);
    expect(label.endsWith("…")).toBe(true);
  });

  it("절단 경계에 걸친 자격증명도 가려진다 — 마스킹이 절단보다 먼저", () => {
    const secretTail = "Q".repeat(40);
    const label = L("web_search", { query: `${"y".repeat(20)} sk-ant-api03-${secretTail}` });
    expect(label.length).toBeLessThanOrEqual(40);
    expect(label).not.toContain("QQQQQQQQ");
  });

  it("검색어·경로 안의 GitHub 토큰이 남지 않는다", () => {
    const token = `ghp_${"Z".repeat(36)}`;
    for (const label of [
      L("web_search", { query: `find ${token}` }),
      L("read_file", { path: `${R}/${token}.txt` }, { workspaceRoot: R }),
    ]) {
      expect(label.length).toBeLessThanOrEqual(40);
      expect(label).not.toContain("ZZZZZZZZ");
    }
  });
});

describe("received_file 라벨 (T-2409)", () => {
  it("AX4 꺼내기는 목적지를 보이고, 목록과 읽기는 도구 이름만", () => {
    expect(L("received_file", {}, { workspaceRoot: R })).toBe("received_file");
    expect(L("received_file", { id: "2026-12-28-0123456789abcdef" }, { workspaceRoot: R })).toBe("received_file");
    expect(L("received_file", { id: "2026-12-28-0123456789abcdef", copy_to: "work/a.zip" }, { workspaceRoot: R })).toBe("received_file(→ work/a.zip)");
    expect(L("received_file", { copy_to: "/Users/someone/secret/a.zip" }, { workspaceRoot: R })).toBe("received_file(→ …/a.zip)");
  });
});
