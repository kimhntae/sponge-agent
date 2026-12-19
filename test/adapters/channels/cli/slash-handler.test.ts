import { describe, it, expect } from "vitest";
import { SlashCommandHandler, withSkillCatalog, type SkillCatalogEntry } from "../../../../src/adapters/channels/cli/slash-handler.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { displayWidth } from "../../../../src/adapters/channels/cli/usage-screen.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSkill(name: string, description = "A skill"): SkillCatalogEntry {
  return { name, description };
}

/** A handler bound to one skill catalog — the gateway's `skill.list` result that ReplApp passes on every call. */
function makeHandler(catalog: SkillCatalogEntry[] = []) {
  const handler = new SlashCommandHandler(cliText("ko").slash);
  return { handle: (input: string) => handler.handle(input, catalog), listCommands: () => handler.listCommands() };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("슬래시 명령 핸들러", () => {
  describe("로컬 명령어", () => {
    it("/help → 내장 명령어 포함된 kind=output", () => {
      const handler = makeHandler();
      const result = handler.handle("/help");
      expect(result.kind).toBe("output");
      if (result.kind === "output") {
        expect(result.text).toContain("/help");
        expect(result.text).toContain("/clear");
        expect(result.text).toContain("/exit");
      }
    });

    it("/clear → kind=clear", () => {
      const result = makeHandler().handle("/clear");
      expect(result).toEqual({ kind: "clear" });
    });

    it("/exit → kind=exit", () => {
      const result = makeHandler().handle("/exit");
      expect(result).toEqual({ kind: "exit" });
    });

    // TC-4a — `/new`는 제거됐다. `/clear` 하나가 세션 초기화를 맡는다.
    it("/new는 더 이상 내장 명령이 아니다", () => {
      const result = makeHandler().handle("/new");
      expect(result).not.toEqual({ kind: "new" });
      expect(result).toEqual({ kind: "submit", message: "/new" });
    });

    it("/session → kind=session-info", () => {
      const result = makeHandler().handle("/session");
      expect(result).toEqual({ kind: "session-info" });
    });

    it("/model → kind=open-model-picker", () => {
      const result = makeHandler().handle("/model");
      expect(result.kind).toBe("open-model-picker");
    });

    // `new`가 예약어에서 풀렸다 — `new`라는 이름의 스킬은 `/new` 원문으로 에이전트에게 간다(T-278 ①).
    it("'new'는 더 이상 예약어가 아니라 스킬이 선점할 수 있다", () => {
      const h = makeHandler([makeSkill("new", "desc")]);
      expect(h.handle("/new")).toEqual({ kind: "submit", message: "/new" });
    });

    it("'clear' 스킬이 있어도 /clear는 내장 명령어", () => {
      const h = makeHandler([makeSkill("clear", "desc")]);
      expect(h.handle("/clear")).toEqual({ kind: "clear" });
    });

    it("/help에 새 명령어와 단축키 힌트 포함", () => {
      const result = makeHandler().handle("/help");
      expect(result.kind).toBe("output");
      if (result.kind === "output") {
        expect(result.text).toContain("/clear");
        expect(result.text).toContain("/session");
        expect(result.text).toContain("!");
      }
    });

    it("/abort → kind=abort", () => {
      const result = makeHandler().handle("/abort");
      expect(result).toEqual({ kind: "abort" });
    });

    it("CP-3a: /compact → { kind: 'compact' } 반환", () => {
      const result = makeHandler().handle("/compact");
      expect(result).toEqual({ kind: "compact" });
    });

    it("CP-3b: /help 텍스트에 /compact 포함", () => {
      const result = makeHandler().handle("/help");
      expect(result.kind).toBe("output");
      if (result.kind === "output") {
        expect(result.text).toContain("/compact");
      }
    });

    it("/help — 라벨 길이와 무관하게 '—' 구분자 정렬이 일치한다 (긴 args 힌트 포함)", () => {
      const result = makeHandler().handle("/help");
      expect(result.kind).toBe("output");
      if (result.kind !== "output") return;
      // 명령 줄만 추린다: 두 칸 들여쓰기 + "/" 로 시작하고 " — " 를 포함.
      const cmdLines = result.text
        .split("\n")
        .filter((l) => /^ {2}\/\S/.test(l) && l.includes("— "));
      expect(cmdLines.length).toBeGreaterThan(5);
      // 18자를 넘는 라벨(`/skills [list|show <n>|…]`)도 포함돼야 이 테스트가 의미 있다.
      expect(cmdLines.some((l) => l.trimStart().indexOf("—") > 20)).toBe(true);
      // 모든 명령 줄에서 "—" 앞까지의 표시 폭이 같다(전각 문자는 2칸).
      const dashCols = new Set(cmdLines.map((l) => displayWidth(l.slice(0, l.indexOf("—")))));
      expect(dashCols.size).toBe(1);
    });

    it("T-242 한글이 든 인자 라벨(/grants [revoke <번호>]) 줄도 '—' 열이 밀리지 않는다", () => {
      const result = makeHandler().handle("/help");
      if (result.kind !== "output") throw new Error("expected output");
      const lines = result.text.split("\n");
      const korean = lines.find((l) => l.trimStart().startsWith("/grants") && /[가-힣]/.test(l.slice(0, l.indexOf("—"))));
      expect(korean, "한글 라벨 줄").toBeDefined();
      const ascii = lines.find((l) => l.trimStart().startsWith("/help"));
      const col = (l: string | undefined) => displayWidth((l ?? "").slice(0, (l ?? "").indexOf("—")));
      expect(col(korean)).toBe(col(ascii));
    });

    it("T-242 영어 /help 도 모든 명령 줄의 '—' 열이 같고, 열은 가장 긴 라벨 + 2칸이다", () => {
      const result = new SlashCommandHandler(cliText("en").slash).handle("/help", []);
      if (result.kind !== "output") throw new Error("expected output");
      const cmdLines = result.text.split("\n").filter((l) => /^ {2}\/\S/.test(l) && l.includes("— "));
      const cols = new Set(cmdLines.map((l) => l.indexOf("—")));
      expect(cols.size).toBe(1);
      const longest = Math.max(...cmdLines.map((l) => l.slice(2, l.indexOf("—")).trimEnd().length));
      expect([...cols][0]).toBe(2 + longest + 2);
    });

    it("/status → submit (제거된 명령어, submit으로 fall-through)", () => {
      const result = makeHandler().handle("/status");
      expect(result).toEqual({ kind: "submit", message: "/status" });
    });

    it("/usage (인수 없음) → 이 세션의 토큰 사용량 표", () => {
      const result = makeHandler().handle("/usage");
      expect(result).toEqual({ kind: "usage" });
    });

    it("/usage는 인자와 무관하게 토큰 표다 — 토글이 아니다", () => {
      expect(makeHandler().handle("/usage off")).toEqual({ kind: "usage" });
      expect(makeHandler().handle("/usage on")).toEqual({ kind: "usage" });
    });

    it("/help + 스킬 — 스킬 이름이 출력에 포함", () => {
      const handler = makeHandler([makeSkill("github", "GitHub CLI")]);
      const result = handler.handle("/help");
      expect(result.kind).toBe("output");
      if (result.kind === "output") {
        expect(result.text).toContain("/github");
      }
    });
  });

  // T-278 ① — the CLI no longer attaches a SKILL.md body; the agent reads the skill with `skill_view`.
  describe("스킬 명령어", () => {
    const skill = makeSkill("github");

    it("T278-1 /스킬이름 은 원문 그대로 submit 되고 skillName 이 없다", () => {
      const bare = makeHandler([skill]).handle("/github");
      expect(bare).toEqual({ kind: "submit", message: "/github" });
      expect("skillName" in bare).toBe(false);
      const withArgs = makeHandler([skill]).handle("/github create issue 제목");
      expect(withArgs).toEqual({ kind: "submit", message: "/github create issue 제목" });
      expect("skillName" in withArgs).toBe(false);
    });

    it("T278-1 카탈로그에 없는 /이름 도 같은 원문 submit 이다 — 스킬 여부로 메시지가 달라지지 않는다", () => {
      expect(makeHandler([]).handle("/deploy prod --force")).toEqual({ kind: "submit", message: "/deploy prod --force" });
    });
  });

  describe("폴백 (알 수 없는 명령어)", () => {
    it("알 수 없는 slash 명령어 → raw 입력으로 submit", () => {
      const result = makeHandler().handle("/unknown");
      expect(result).toEqual({ kind: "submit", message: "/unknown", skillName: undefined });
    });

    it("인수 있는 알 수 없는 slash 명령어 → 전체 raw 입력으로 submit", () => {
      const result = makeHandler().handle("/unknown some args");
      expect(result).toEqual({ kind: "submit", message: "/unknown some args", skillName: undefined });
    });
  });

  describe("/help 스킬 블록 — skill.list 카탈로그 (T-278 ①)", () => {
    const skillLines = (text: string) => {
      const lines = text.split("\n");
      const start = lines.indexOf(cliText("ko").slash.loadedSkills);
      if (start === -1) return [];
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((l) => l.trim() === "");
      return end === -1 ? rest : rest.slice(0, end);
    };

    it("T278-2 넘긴 카탈로그의 스킬 이름·설명이 로드된 스킬 블록에 나온다", () => {
      const help = makeHandler([makeSkill("deploy", "배포"), makeSkill("lint", "검사")]).handle("/help");
      if (help.kind !== "output") throw new Error("output expected");
      const block = skillLines(help.text);
      expect(block).toHaveLength(2);
      expect(block[0]).toContain("/deploy");
      expect(block[0]).toContain("배포");
      expect(block[1]).toContain("/lint");
    });

    it("S1 공용·번들 스킬이 든 카탈로그도 출처 구분 없이 /help 블록과 / 후보에 나온다 (T-284)", () => {
      const catalog = [makeSkill("w2-hello", "공용 인사"), makeSkill("web-access", "번들")];
      const help = makeHandler(catalog).handle("/help");
      if (help.kind !== "output") throw new Error("output expected");
      const block = skillLines(help.text).join("\n");
      expect(block).toContain("/w2-hello");
      expect(block).toContain("/web-access");
      const names = withSkillCatalog(makeHandler().listCommands(), catalog).map((c) => c.name);
      expect(names).toEqual(expect.arrayContaining(["w2-hello", "web-access"]));
    });

    it("T278-2 빈 카탈로그면 스킬 블록이 없다", () => {
      const help = makeHandler([]).handle("/help");
      expect(help.kind === "output" && help.text).not.toContain(cliText("ko").slash.loadedSkills);
    });

    it("T278-3 내장과 이름이 겹치는 스킬·중복 이름은 빼고 withSkillCatalog 와 같은 집합을 낸다", () => {
      const catalog = [makeSkill("clear", "가짜"), makeSkill("deploy", "배포"), makeSkill("deploy", "배포")];
      const help = makeHandler(catalog).handle("/help");
      if (help.kind !== "output") throw new Error("output expected");
      const names = skillLines(help.text).map((l) => l.trim().split(/\s+/)[0]);
      const expected = withSkillCatalog(makeHandler().listCommands(), catalog).filter((c) => c.kind === "skill").map((c) => `/${c.name}`);
      expect(names).toEqual(["/deploy"]);
      expect(names).toEqual(expected);
    });
  });

  describe("종료 단어 (T-278 ③)", () => {
    it("T278-5 맨 q 는 종료가 아니라 일반 메시지다", () => {
      expect(makeHandler().handle("q")).toEqual({ kind: "submit", message: "q" });
      expect(makeHandler().handle("Q")).toEqual({ kind: "submit", message: "Q" });
    });

    it("T278-6 맨 exit·quit 는 대소문자 무관 종료, /exit 도 종료", () => {
      expect(makeHandler().handle("exit")).toEqual({ kind: "exit" });
      expect(makeHandler().handle("QUIT")).toEqual({ kind: "exit" });
      expect(makeHandler().handle("/exit")).toEqual({ kind: "exit" });
      expect(makeHandler().handle("quitting")).toEqual({ kind: "submit", message: "quitting" });
      expect(makeHandler().handle("exit now")).toEqual({ kind: "submit", message: "exit now" });
    });
  });

  describe("slash 아닌 입력", () => {
    it("일반 메시지 → 메시지 그대로 submit", () => {
      const result = makeHandler().handle("hello world");
      expect(result).toEqual({ kind: "submit", message: "hello world", skillName: undefined });
    });

    it("앞에 공백 있는 slash 아닌 메시지 → submit", () => {
      const result = makeHandler().handle("  hello");
      expect(result).toEqual({ kind: "submit", message: "  hello", skillName: undefined });
    });
  });

  describe("listCommands — 타입어헤드 후보 (단일 소스)", () => {
    it("AC-2: 내장 명령 16개를 반환", () => {
      const cmds = makeHandler().listCommands();
      const names = cmds.map((c) => c.name);
      // 2026-10-19 /resume 추가로 15, 2026-11-25 /browser(T-1471) 추가로 16.
      expect(cmds).toHaveLength(16);
      // 이 목록은 곧 **예약어 목록**이다 — 여기 있는 이름의 스킬은 `/name`으로 부를 수 없다.
      expect(names).toEqual([
        "help", "clear", "resume", "session", "model", "project", "skills",
        "abort", "compact", "usage", "context", "grants", "bypass", "structure", "browser", "exit",
      ]);
    });

    it("후보에 kind가 붙는다 — 내장은 builtin, 스킬은 skill", () => {
      const cmds = withSkillCatalog(makeHandler().listCommands(), [makeSkill("github", "GitHub CLI")]);
      expect(cmds.find((c) => c.name === "clear")?.kind).toBe("builtin");
      expect(cmds.find((c) => c.name === "github")?.kind).toBe("skill");
      expect(cmds.every((c) => c.kind !== undefined)).toBe(true);
    });

    it("AC-2: 카탈로그의 스킬이 후보에 머지됨 (name/description 포함)", () => {
      const cmds = withSkillCatalog(makeHandler().listCommands(), [
        makeSkill("github", "GitHub CLI"),
        makeSkill("notion", "Notion API"),
      ]);
      // 내장 16(2026-10-14 /structure·2026-10-19 /resume·2026-11-25 /browser 추가) + 스킬 2
      expect(cmds).toHaveLength(18);
      const github = cmds.find((c) => c.name === "github");
      expect(github).toEqual({ name: "github", description: "GitHub CLI", kind: "skill" });
    });

    it("T278-4 listCommands() 는 내장만 돌려준다 — 카탈로그가 있어도 스킬은 withSkillCatalog 가 더한다", () => {
      const cmds = makeHandler([makeSkill("github")]).listCommands();
      expect(cmds.every((c) => c.kind === "builtin")).toBe(true);
      expect(cmds).toHaveLength(16);
    });

    it("T278-7 /project 힌트가 list·use·new·delete 를 모두 담는다", () => {
      const hint = "[list|use <name>|new <name>|delete [<name>]]";
      expect(makeHandler().listCommands().find((c) => c.name === "project")?.args).toBe(hint);
      const help = makeHandler().handle("/help");
      expect(help.kind === "output" && help.text).toContain(`/project ${hint}`);
    });

    it("내장 명령은 args 힌트를 보존 (bypass)", () => {
      const bypass = makeHandler().listCommands().find((c) => c.name === "bypass");
      expect(bypass?.args).toBe("[on|off]");
    });
  });

  describe("AC-3: buildHelpText 동치 (단일 소스 파생 후)", () => {
    it("모든 내장 명령 이름과 설명이 도움말에 등장", () => {
      const result = makeHandler().handle("/help");
      expect(result.kind).toBe("output");
      if (result.kind !== "output") return;
      const text = result.text;
      for (const name of ["help", "clear", "session", "model", "abort", "compact", "usage", "exit"]) {
        expect(text).toContain(`/${name}`);
      }
      // TC-4b — 제거된 명령이 도움말에 남아 있으면 안 된다.
      expect(text).not.toContain("/new");
      // TC-4e — D2(기록 보존)를 사용자에게 알린다.
      expect(text).toContain("보관");
      expect(text).toContain("이 도움말 출력");
      expect(text).toContain("전체 화면으로 표시");
      expect(text).toContain("[on|off]");
      // 정적 섹션 보존
      expect(text).toContain("입력 단축키:");
      expect(text).toContain("!<명령어>");
      expect(text).toContain("등록되지 않은 /command는 그대로 모델에 전달됩니다.");
    });
  });

  describe("인수 파싱", () => {
    it("스킬 이름 뒤 공백 여러 개도 원문 그대로 간다", () => {
      const result = makeHandler([makeSkill("github")]).handle("/github  create  issue");
      expect(result).toEqual({ kind: "submit", message: "/github  create  issue" });
    });
  });
});

/** `/skills` 명령 (AC-11). */
describe("/skills 명령", () => {
  it("하위 명령을 args로 그대로 넘긴다", () => {
    const h = makeHandler();
    expect(h.handle("/skills list")).toEqual({ kind: "skill", args: "list" });
    expect(h.handle("/skills approve deploy-check")).toEqual({
      kind: "skill",
      args: "approve deploy-check",
    });
  });

  it("인자 없는 /skills도 skill kind로 간다 (핸들러가 피커 또는 텍스트 목록을 고른다)", () => {
    expect(makeHandler().handle("/skills")).toEqual({ kind: "skill", args: "" });
  });

  it("타입어헤드 목록에 포함된다", () => {
    const names = makeHandler().listCommands().map((c) => c.name);
    expect(names).toContain("skills");
    expect(names).not.toContain("skill");
  });

  it("help에 /skills가 있고 옛 /skill 줄은 없다", () => {
    const result = makeHandler().handle("/help");
    if (result.kind !== "output") throw new Error("output expected");
    expect(result.text).toContain("/skills");
    expect(result.text).not.toMatch(/\/skill(?![s\w-])/);
  });

  /** 옛 이름은 별칭이 아니다 — 실행하지 않고, `/skills` 와 한 글자 차이라 오타로 알려 준다 (T-2104). */
  it("/skill은 빌트인이 아니다 — 실행하지 않고 /skills 를 권한다", () => {
    const h = makeHandler();
    expect(h.handle("/skill")).toMatchObject({ kind: "typo", input: "/skills" });
    expect(h.handle("/skill list")).toMatchObject({ kind: "typo", input: "/skills list" });
  });

  it("'skill'이라는 이름의 스킬은 /skill 원문으로 에이전트에게 간다", () => {
    const h = makeHandler([makeSkill("skill")]);
    expect(h.handle("/skill")).toEqual({ kind: "submit", message: "/skill" });
  });

  /**
   * 빌트인이 스킬 이름보다 먼저 매칭된다 — D6에서 수용한 트레이드오프를 문서가 아니라
   * 테스트로 남긴다. `help`·`new`·`model` 등 기존 예약어 12개와 같은 성질이다.
   */
  it("'skills'라는 이름의 스킬보다 빌트인이 우선한다", () => {
    const h = makeHandler([makeSkill("skills")]);
    expect(h.handle("/skills")).toEqual({ kind: "skill", args: "" });
  });

  /** 다른 이름의 스킬은 여전히 직접 호출된다 — 과잉 예약 방어. */
  it("다른 스킬 이름은 영향받지 않는다", () => {
    const h = makeHandler([makeSkill("github")]);
    expect(h.handle("/github")).toEqual({ kind: "submit", message: "/github" });
  });

  it("/ctx-viz는 더 이상 명령이 아니다 — 알 수 없는 명령으로 일반 메시지가 되고 도움말·목록에 없다", () => {
    const h = makeHandler([]);
    expect(h.handle("/ctx-viz")).toEqual({ kind: "submit", message: "/ctx-viz" });
    expect(h.listCommands().map((c) => c.name)).not.toContain("ctx-viz");
    const help = h.handle("/help");
    expect(help).toMatchObject({ kind: "output" });
    expect((help as { text: string }).text).not.toContain("ctx-viz");
    expect((help as { text: string }).text).toContain("usage");
  });

  /** 하이픈이 든 스킬 이름이다 — parse()가 이름을 자르지 않는지 고정한다. */
  it("하이픈이 든 이름의 스킬을 온전히 파싱한다", () => {
    const h = makeHandler([makeSkill("my-skill")]);
    expect(h.handle("/my-skill x")).toEqual({ kind: "submit", message: "/my-skill x" });
  });

  it("/cost는 더 이상 빌트인이 아니다 — 목록에 없고 스킬이 없으면 일반 메시지로 간다", () => {
    const h = makeHandler([]);
    expect(h.listCommands().map((d) => d.name)).not.toContain("cost");
    expect(h.handle("/cost")).toEqual({ kind: "submit", message: "/cost" });
  });

  // 코드 프로젝트 모드 폐지와 함께 제거(project-fs-boundary D-A5, Checkpoint A 결정).
  it("T-A59a /init은 더 이상 빌트인이 아니다 — 목록에 없고 init 결과를 내지 않는다", () => {
    const h = makeHandler([]);
    expect(h.listCommands().map((c) => c.name)).not.toContain("init");
    expect(h.handle("/init")).not.toEqual(expect.objectContaining({ kind: "init" }));
  });

  it("/context는 인자를 그대로 넘긴다", () => {
    const h = makeHandler([]);
    expect(h.handle("/context ticket PROJ-123")).toEqual({ kind: "context", args: "ticket PROJ-123" });
    expect(h.handle("/context")).toEqual({ kind: "context", args: "" });
    expect(h.handle("/context clear")).toEqual({ kind: "context", args: "clear" });
  });
});

describe("withSkillCatalog — 게이트웨이 스킬 카탈로그 머지", () => {
  const base = makeHandler().listCommands();

  it("활성 스킬이 skill 후보로 붙는다 (이름·설명 보존)", () => {
    const merged = withSkillCatalog(base, [{ name: "naver-stock", description: "시총 상위" }, { name: "nodesc" }]);
    expect(merged.find((c) => c.name === "naver-stock")).toEqual({ name: "naver-stock", description: "시총 상위", kind: "skill" });
    expect(merged.find((c) => c.name === "nodesc")).toEqual({ name: "nodesc", description: "", kind: "skill" });
    expect(merged).toHaveLength(base.length + 2);
  });

  it("내장과 이름이 겹치면 내장이 이긴다 (dispatch 우선순위와 일치)", () => {
    const merged = withSkillCatalog(base, [{ name: "clear", description: "가짜" }]);
    expect(merged.filter((c) => c.name === "clear")).toHaveLength(1);
    expect(merged.find((c) => c.name === "clear")?.kind).toBe("builtin");
  });

  it("카탈로그 안의 중복 이름은 한 번만", () => {
    const merged = withSkillCatalog(base, [{ name: "a" }, { name: "a" }]);
    expect(merged.filter((c) => c.name === "a")).toHaveLength(1);
  });

  it("빈 카탈로그면 내장 그대로", () => {
    expect(withSkillCatalog(base, [])).toEqual(base);
  });
});

describe("/structure (명세 WM-04, run 20261014_project-structure-review §5 O1~O4)", () => {
  it("O2 인자를 그대로 실어 structure 결과를 낸다", () => {
    const handler = makeHandler();
    expect(handler.handle("/structure")).toEqual({ kind: "structure", args: "" });
    expect(handler.handle("/structure apply")).toEqual({ kind: "structure", args: "apply" });
    expect(handler.handle("/structure apply 1,3")).toEqual({ kind: "structure", args: "apply 1,3" });
    expect(handler.handle("/structure reject")).toEqual({ kind: "structure", args: "reject" });
    expect(handler.handle("/structure undo")).toEqual({ kind: "structure", args: "undo" });
  });

  it("O4 도움말과 자동완성 후보에 /structure 가 인자 힌트와 함께 있다", () => {
    const handler = makeHandler();
    const structure = handler.listCommands().find((c) => c.name === "structure");
    expect(structure).toMatchObject({ kind: "builtin", args: "[apply [n,n]|reject|undo|rename <n> <path>]" });
    const help = handler.handle("/help");
    expect(help.kind === "output" && help.text).toContain("/structure");
  });

  it("O4 스킬 이름 structure 는 내장 명령에 가려진다 — 예약어가 하나 늘었다", () => {
    const result = makeHandler([makeSkill("structure", "x")]).handle("/structure");
    expect(result).toEqual({ kind: "structure", args: "" });
  });
});

describe("/resume (T-021)", () => {
  it("C-55 /resume → kind=resume, 인자가 붙어도 같다", () => {
    expect(makeHandler().handle("/resume")).toEqual({ kind: "resume" });
    expect(makeHandler().handle("/resume abc")).toEqual({ kind: "resume" });
  });

  it("C-55 같은 이름의 스킬보다 내장 명령이 우선한다", () => {
    expect(makeHandler([makeSkill("resume", "x")]).handle("/resume")).toEqual({ kind: "resume" });
  });

  it("C-55 도움말·자동완성 후보에 /resume 이 설명과 함께 있고, 설명은 ko·en 둘 다 있다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = cliText(locale).slash;
      expect(text.commands.resume.length).toBeGreaterThan(0);
      const handler = new SlashCommandHandler(text);
      expect(handler.listCommands().find((c) => c.name === "resume")).toMatchObject({
        kind: "builtin",
        description: text.commands.resume,
      });
      const help = handler.handle("/help", []);
      expect(help.kind === "output" && help.text).toContain("/resume");
    }
    expect(cliText("ko").slash.commands.resume).not.toBe(cliText("en").slash.commands.resume);
  });
});

describe("내장 명령의 한 글자 오타 (T-2104)", () => {
  const handler = (locale: "ko" | "en" = "ko") => new SlashCommandHandler(cliText(locale).slash);

  it("H1 안내 한 줄과, 이름만 바로잡고 뒤는 친 그대로인 입력을 낸다", () => {
    expect(handler().handle("/proejct delete", [])).toEqual({
      kind: "typo",
      text: "'/proejct' 명령은 없어요 — /project 인가요?",
      input: "/project delete",
    });
    expect(handler().handle("/proejct  new  a  설명 ", [])).toMatchObject({ kind: "typo", input: "/project  new  a  설명 " });
    expect(handler("en").handle("/proejct", [])).toEqual({
      kind: "typo",
      text: "There is no '/proejct' command — did you mean /project?",
      input: "/project",
    });
  });

  it("H2 같은 이름의 활성 스킬이 있으면 오타가 아니다", () => {
    expect(handler().handle("/proejct x", [makeSkill("proejct")])).toEqual({ kind: "submit", message: "/proejct x" });
  });

  it("H3 먼 이름과 경로는 에이전트에 그대로 간다", () => {
    for (const input of ["/unknown", "/deploy prod --force", "/tmp/foo"]) {
      expect(handler().handle(input, [])).toEqual({ kind: "submit", message: input });
    }
  });

  it("H4 스킬 목록을 아직 못 받았으면 판정하지 않고, /help 는 스킬 절 없이 나온다", () => {
    expect(handler().handle("/proejct delete", undefined)).toEqual({ kind: "submit", message: "/proejct delete" });
    expect(handler().handle("/help", undefined)).toEqual(handler().handle("/help", []));
  });
});
