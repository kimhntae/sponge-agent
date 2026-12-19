import { describe, expect, it } from "vitest";
import * as writeGuard from "../../../src/core/projects/write-guard.js";
import {
  checkManagedFile,
  detectManagedFileTargetPath,
  touchesDailyLogPath,
  touchesPrivateFilePath,
  touchesSkillTreePath,
} from "../../../src/core/projects/write-guard.js";
import {
  detectManagedFileTarget,
  detectSkillFileTarget,
  touchesPrivateFile,
} from "../../../src/core/security/project-path-command.js";
import { touchesPrivateFileMutation } from "../../../src/core/security/private-file-write.js";
import { DEFAULT_BUDGETS } from "../../../src/contracts/projects/manifest.js";
import { renderStructureMd } from "../../../src/core/projects/structure-doc.js";

/** 삭제 보호용 — `SKILL_FILE_RE`(쓰기 감시)와 달리 초안·휴지통·스킬 루트까지 포함한다. */
describe("touchesSkillTreePath", () => {
  it("스킬 루트와 그 하위 전부 true", () => {
    expect(touchesSkillTreePath("/home/u/.sponge/projects/p/skills")).toBe(true);
    expect(touchesSkillTreePath("/home/u/.sponge/projects/p/skills/a/SKILL.md")).toBe(true);
    expect(touchesSkillTreePath("/home/u/.sponge/projects/p/skills/.pending/x")).toBe(true);
    expect(touchesSkillTreePath("/home/u/.sponge/projects/p/skills/.trash/y/SKILL.md")).toBe(true);
  });

  it("접두사만 같은 형제·다른 관리 파일은 false", () => {
    expect(touchesSkillTreePath("/home/u/.sponge/projects/p/skillsx")).toBe(false);
    expect(touchesSkillTreePath("/home/u/.sponge/projects/p/memory.md")).toBe(false);
    expect(touchesSkillTreePath("/home/u/work/skills/a")).toBe(false);
  });
});

describe("detectManagedFileTarget", () => {
  it("관리 파일 3종을 프로젝트 id와 함께 감지", () => {
    expect(detectManagedFileTarget("cat ~/.sponge/projects/stocks/PROJECT.md")).toEqual({
      projectId: "stocks",
      file: "PROJECT.md",
    });
    expect(
      detectManagedFileTarget("echo x >> /home/u/.sponge/projects/daily/todo.md"),
    ).toEqual({ projectId: "daily", file: "todo.md" });
    expect(detectManagedFileTarget("sed -i s/a/b/ ~/.sponge/projects/dev/memory.md")).toEqual({
      projectId: "dev",
      file: "memory.md",
    });
  });

  it("일일 로그·무관 명령은 null", () => {
    expect(detectManagedFileTarget("cat ~/.sponge/projects/stocks/memory/2026-07-06.md")).toBeNull();
    expect(detectManagedFileTarget("ls -la")).toBeNull();
  });
});

describe("touchesPrivateFile (ProjectPrivacyPolicy 공유)", () => {
  it("개인층은 true, PROJECT.md는 false", () => {
    expect(touchesPrivateFile("cat ~/.sponge/projects/stocks/memory.md")).toBe(true);
    expect(touchesPrivateFile("cat ~/.sponge/projects/stocks/todo.md")).toBe(true);
    expect(touchesPrivateFile("cat ~/.sponge/projects/stocks/memory/2026-07-06.md")).toBe(true);
    expect(touchesPrivateFile("cat ~/.sponge/projects/stocks/PROJECT.md")).toBe(false);
  });

  /**
   * 2026-08-22 회귀 — 프로젝트명 세그먼트가 슬래시를 넘어가던 시절엔 literally "memory"라는
   * 이름의 스킬이 개인층 memory.md로 오판됐다("skills/"를 건너뛰어 매칭). 세그먼트 경계를
   * 명시한 뒤로는 project 이름 바로 다음 세그먼트만 대상이라 스킬 디렉토리는 걸리지 않는다.
   */
  it("스킬 이름이 'memory'여도 개인층으로 오판하지 않는다 (슬래시 넘김 오탐 회귀)", () => {
    expect(touchesPrivateFile("cat ~/.sponge/projects/stocks/skills/memory/SKILL.md")).toBe(false);
    expect(touchesPrivateFilePath("/home/u/.sponge/projects/stocks/skills/memory/SKILL.md")).toBe(false);
  });

  it("touchesPrivateFilePath도 같은 패턴을 절대경로에 적용한다", () => {
    expect(touchesPrivateFilePath("/home/u/.sponge/projects/stocks/memory.md")).toBe(true);
    expect(touchesPrivateFilePath("/home/u/.sponge/projects/stocks/PROJECT.md")).toBe(false);
  });

  it.each(["memoryX.md", "memoryX/a.md"])("경계 문자 오판 없음: %s 는 개인층이 아니다", (rel) => {
    expect(touchesPrivateFilePath(`/home/u/.sponge/projects/stocks/${rel}`)).toBe(false);
  });
});

describe("checkManagedFile", () => {
  const HANGUL = /[가-힣]/;
  const damaged = (content: string) =>
    checkManagedFile(content, "PROJECT.md", DEFAULT_BUDGETS).filter((f) => f.kind === "project_md_damaged");
  /** 제목 줄만 지운 같은 내용 — "옛 표기는 없는 줄과 같다"의 비교 대상. */
  const withoutHeadings = (content: string) => content.split("\n").filter((line) => !line.trim().startsWith("## ")).join("\n");

  it("K2 H4 PROJECT.md 필수 헤딩 소실 → damaged, 사유는 빠진 제목만 영어로 가리킨다", () => {
    const findings = checkManagedFile("# stocks\n\n## Identity\n내용", "PROJECT.md", DEFAULT_BUDGETS);
    expect(findings.some((f) => f.kind === "project_md_damaged")).toBe(true);
    // 2026-10-11: 필수 헤딩이 정체성·반드시 한다·절대 하지 않는다로 바뀌었다(템플릿 v2).
    expect(findings[0]!.detail).toContain("## Always");
    expect(damaged("# stocks\n\n## Identity\n내용")).toHaveLength(1);
    expect(findings[0]!.detail).toContain("## Never");
    expect(findings[0]!.detail).not.toContain("## Identity");
    expect(findings[0]!.detail).not.toMatch(HANGUL);
  });

  it("K1 H2 PROJECT.md 헤딩 온전 → damaged 없음", () => {
    const ok = "# s\n## Identity\nx\n## Always\ny\n## Never\nz";
    expect(checkManagedFile(ok, "PROJECT.md", DEFAULT_BUDGETS)).toEqual([]);
  });

  it.each([
    ["뒤에 글자가 붙은 줄", "## Never mind"],
    ["문장 안의 글자", "text ## Never"],
    ["한 단계 아래 제목", "### Never"],
    ["코드 표기", "`## Never`"],
  ])("K3 H5 영어 제목은 줄 전체로만 인정한다 — %s 은 제목이 아니다", (_label, line) => {
    const findings = damaged(["# s", "## Identity", "x", "## Always", "y", line, "z"].join("\n"));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.detail).toContain("## Never");
  });

  it("K5 H5 앞뒤 공백이 있는 영어 제목 줄은 인정한다", () => {
    expect(damaged(["# s", "## Identity", "x", "## Always", "y", "  ## Never  ", "z"].join("\n"))).toEqual([]);
  });

  it("K4 제목 소실의 사유 문장은 글자까지 그대로다", () => {
    const findings = damaged(["# s", "## Identity", "x"].join("\n"));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.detail).toBe("PROJECT.md lost required headings: ## Always, ## Never");
  });

  it("N1 한글 제목 셋의 PROJECT.md 는 제목이 없는 파일과 같다 — 영어 셋이 다 소실이다", () => {
    const korean = ["# s", "## 정체성", "x", "## 반드시 한다", "y", "## 절대 하지 않는다", "z"].join("\n");
    const findings = damaged(korean);
    expect(findings).toHaveLength(1);
    for (const heading of ["## Identity", "## Always", "## Never"]) expect(findings[0]!.detail).toContain(heading);
    expect(findings[0]!.detail).not.toMatch(HANGUL);
    expect(findings).toEqual(damaged(withoutHeadings(korean)));
  });

  it("N2 영어 둘과 한글 하나가 섞이면 한글 자리의 제목이 소실이다", () => {
    const findings = damaged(["# s", "## Identity", "x", "## 반드시 한다", "y", "## Never", "z"].join("\n"));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.detail).toContain("## Always");
    expect(findings[0]!.detail).not.toContain("## Identity");
    expect(findings[0]!.detail).not.toContain("## Never");
  });

  it("N3 한글 제목 뒤에 글자가 붙은 파일도 같다 — 옛 표기를 위한 규칙은 없다", () => {
    const korean = ["# s", "## 정체성 (v2)", "x", "## 반드시 한다:", "y", "## 절대 하지 않는다", "z"].join("\n");
    const findings = damaged(korean);
    expect(findings).toHaveLength(1);
    for (const heading of ["## Identity", "## Always", "## Never"]) expect(findings[0]!.detail).toContain(heading);
    expect(findings).toEqual(damaged(withoutHeadings(korean)));
  });

  it("예산 초과 → budget_exceeded", () => {
    const big = "가".repeat(DEFAULT_BUDGETS.todoMd + 1);
    const findings = checkManagedFile(big, "todo.md", DEFAULT_BUDGETS);
    expect(findings.some((f) => f.kind === "budget_exceeded")).toBe(true);
  });

  it("K6 memory.md는 헤딩 검사 안 함 (개인층)", () => {
    expect(checkManagedFile("아무거나", "memory.md", DEFAULT_BUDGETS)).toEqual([]);
  });
});

/**
 * detectSkillFileTarget — 활성 티어만 매칭 (AC-3).
 *
 * **양방향으로 고정하는 이유**: 한 방향(활성=매칭)만 검사하면 정규식이 `.pending`까지
 * 잡아도 전부 초록이다. 그러면 `skill_create`가 런타임에 자기 정책에 막혀 초안 작성이
 * 실패하고, "활성화 시점 승인" 설계 전체가 무너진다. 과잉 차단도 결함이다.
 */
describe("detectSkillFileTarget — 활성 티어 한정 (AC-3)", () => {
  const ROOT = "/home/u/.sponge/projects/p1/skills";

  it("활성 스킬 파일을 감지한다", () => {
    expect(detectSkillFileTarget(`${ROOT}/deploy/SKILL.md`)).toEqual({
      projectId: "p1",
      skillName: "deploy",
    });
  });

  it("bash 명령 문자열에서도 감지한다", () => {
    expect(detectSkillFileTarget(`cat > ${ROOT}/deploy/SKILL.md <<'EOF'`)).toEqual({
      projectId: "p1",
      skillName: "deploy",
    });
  });

  /** ★ 이 두 케이스가 없으면 정규식 과잉 차단이 드러나지 않는다. */
  it("pending 초안은 감지하지 않는다 — skill_create의 정상 경로", () => {
    expect(detectSkillFileTarget(`${ROOT}/.pending/deploy/SKILL.md`)).toBeNull();
  });

  it("trash 보관본도 감지하지 않는다", () => {
    expect(detectSkillFileTarget(`${ROOT}/.trash/deploy/SKILL.md`)).toBeNull();
  });

  it("SKILL.md가 아닌 파일은 대상이 아니다", () => {
    expect(detectSkillFileTarget(`${ROOT}/deploy/README.md`)).toBeNull();
  });

  it("관리 파일은 MANAGED_FILE_RE 관할이라 여기서 안 잡힌다", () => {
    expect(detectSkillFileTarget("/home/u/.sponge/projects/p1/PROJECT.md")).toBeNull();
  });

  /** 세그먼트 경계 명시 — PRIVATE_FILE_RE의 슬래시 넘김 오탐을 재현하지 않는다. */
  it("스킬 이름 세그먼트는 슬래시를 넘지 않는다", () => {
    expect(detectSkillFileTarget(`${ROOT}/a/b/SKILL.md`)).toBeNull();
  });

  /** 반대 방향 — 스킬이 관리 파일로 오인되면 PROJECT.md 헤딩 검사가 걸려 전부 오탐이 된다. */
  it("스킬 파일이 관리 파일로 오인되지 않는다", () => {
    expect(detectManagedFileTarget(`${ROOT}/deploy/SKILL.md`)).toBeNull();
  });
});

describe("touchesPrivateFileMutation — 개인층 읽기/쓰기 구분", () => {
  const privatePath = "/home/u/.sponge/projects/stocks/memory.md";

  it.each([
    [`echo x > ${privatePath}`, "리다이렉션"],
    [`echo x >> ${privatePath}`, "append 리다이렉션"],
    [`sed -i 's/a/b/' ${privatePath}`, "in-place 편집"],
    [`cat x | tee ${privatePath}`, "tee"],
    [`mv /tmp/x ${privatePath}`, "mv"],
    [`cp /tmp/x ${privatePath}`, "cp"],
    [`rm ${privatePath}`, "rm"],
    [`truncate -s 0 ${privatePath}`, "truncate"],
  ])("변경 연산을 잡는다: %s (%s)", (command) => {
    expect(touchesPrivateFileMutation(command)).toBe(true);
  });

  it.each([
    `cat ${privatePath}`,
    `grep 배당 ${privatePath}`,
    `head -n 5 ${privatePath}`,
  ])("순수 읽기는 변경으로 보지 않는다: %s", (command) => {
    expect(touchesPrivateFileMutation(command)).toBe(false);
  });

  it("개인층이 없는 경로의 변경은 대상이 아니다", () => {
    expect(touchesPrivateFileMutation("echo x > /tmp/scratch.md")).toBe(false);
  });

  /**
   * 의도된 과대 차단 — 명령을 해석해 대상을 추론하지 않기 때문이다.
   * 개인층을 읽어서 **다른 곳에** 쓰는 명령도 거부된다. 축을 잘못 골라 여는 것보다
   * 넓게 막는 쪽이 안전하며, 정밀 판정의 책임은 커널 층 allowlist에 있다.
   */
  it("[의도된 과대 차단] 개인층을 읽어 다른 곳에 쓰는 명령도 변경으로 본다", () => {
    expect(touchesPrivateFileMutation(`grep x ${privatePath} > /tmp/out`)).toBe(true);
  });
});

const VARIANTS: ReadonlyArray<readonly [string, string]> = [
  ["PROJECT.md", "PROJECT.MD"], ["PROJECT.md", "project.md"], ["PROJECT.md", "Project.MD"],
  ["STRUCTURE.md", "STRUCTURE.MD"], ["STRUCTURE.md", "structure.md"], ["STRUCTURE.md", "Structure.md"],
  ["todo.md", "TODO.MD"], ["todo.md", "todo.md"], ["todo.md", "Todo.Md"],
  ["memory.md", "MEMORY.MD"], ["memory.md", "memory.md"], ["memory.md", "MEMORY.md"],
];
const COMMANDS: ReadonlyArray<(p: string) => string> = [
  (p) => `cat ~/.sponge/projects/stocks/${p}`,
  (p) => `echo x >> ~/.sponge/projects/stocks/${p}`,
  (p) => `sed -i s/a/b/ ~/.sponge/projects/stocks/${p}`,
  (p) => `echo x | tee ~/.sponge/projects/stocks/${p}`,
];

describe("관리 파일 감지 — 대소문자 변형은 정식 표기로 돌려준다", () => {
  it.each(VARIANTS)("MC-06 detectManagedFileTarget 정식 %s ← %s", (canonical, variant) => {
    for (const cmd of COMMANDS) {
      expect(detectManagedFileTarget(cmd(variant))).toEqual({ projectId: "stocks", file: canonical });
    }
  });

  it("MC-07 projectId 소문자화는 그대로", () => {
    expect(detectManagedFileTarget("echo x > ~/.sponge/projects/Stocks/TODO.MD")).toEqual({
      projectId: "stocks",
      file: "todo.md",
    });
  });

  it.each(VARIANTS)("MC-08 detectManagedFileTargetPath 정식 %s ← %s", (canonical, variant) => {
    expect(detectManagedFileTargetPath(`/home/u/.sponge/projects/stocks/${variant}`)).toEqual({
      projectId: "stocks",
      file: canonical,
    });
  });

  it("MC-09 감지한 file 을 그대로 checkManagedFile 에 넣어도 던지지 않고 정식 이름으로 부른 것과 같다", () => {
    const detect = (name: string) => detectManagedFileTarget(`echo x > projects/s/${name}`)!.file;

    const brokenProject = checkManagedFile("# 헤딩 없음", detect("project.md"), DEFAULT_BUDGETS);
    expect(brokenProject).toEqual(checkManagedFile("# 헤딩 없음", "PROJECT.md", DEFAULT_BUDGETS));
    expect(brokenProject.map((f) => f.kind)).toContain("project_md_damaged");

    const bigTodo = "x".repeat(DEFAULT_BUDGETS.todoMd + 1);
    const overBudget = checkManagedFile(bigTodo, detect("TODO.MD"), DEFAULT_BUDGETS);
    expect(overBudget).toEqual(checkManagedFile(bigTodo, "todo.md", DEFAULT_BUDGETS));
    expect(overBudget.map((f) => f.kind)).toContain("budget_exceeded");

    const structure = renderStructureMd();
    expect(checkManagedFile(structure, detect("Structure.md"), DEFAULT_BUDGETS)).toEqual(
      checkManagedFile(structure, "STRUCTURE.md", DEFAULT_BUDGETS),
    );

    expect(checkManagedFile("아무 내용", detect("MEMORY.md"), DEFAULT_BUDGETS)).toEqual([]);
  });

  it.each(["NOTES.MD", "xproject.md", "notes/Project.md", "skills/MEMORY/SKILL.md"])(
    "MC-10 닮은 이름의 변형 %s 은 계속 null",
    (name) => {
      expect(detectManagedFileTargetPath(`/home/u/.sponge/projects/stocks/${name}`)).toBeNull();
    },
  );

  it.each([
    ["PROJECT.md", "pRoJeCt.Md"], ["STRUCTURE.md", "structure.MD"], ["todo.md", "ToDo.md"], ["memory.md", "Memory.MD"],
  ])("MC-14 관리 파일 판정은 대소문자를 가리지 않는다(i 플래그): %s ← %s", (canonical, variant) => {
    expect(detectManagedFileTargetPath(`/home/u/.sponge/PROJECTS/Stocks/${variant}`)).toEqual({
      projectId: "stocks",
      file: canonical,
    });
  });
});

describe("touchesDailyLogPath (run 20261015_delete-guard-reason W1~W6)", () => {
  const P = "/home/u/.sponge/projects/stocks";

  it("W1·W2' memory 아래의 파일(보관 로그 포함)은 true", () => {
    expect(touchesDailyLogPath(`${P}/memory/2026-07-06.md`)).toBe(true);
    expect(touchesDailyLogPath(`${P}/memory/archive/2026-01-01.md`)).toBe(true);
  });

  it("WM-03 memory/logs/·memory/summary/ 의 파일도 일일 로그 경로다 (일일 요약 D1)", () => {
    expect(touchesDailyLogPath(`${P}/memory/logs/2026-10-17.md`)).toBe(true);
    expect(touchesDailyLogPath(`${P}/memory/summary/2026-10-17.md`)).toBe(true);
    expect(touchesDailyLogPath(`${P}/memory/distill/2026-10-18-090507.md`)).toBe(true);
  });

  it("W2 memory 폴더 자체는 false — 판정 범위를 base 의 개인층 패턴과 같게 둔다", () => {
    expect(touchesDailyLogPath(`${P}/memory`)).toBe(false);
  });

  it("W3 memory.md·todo.md 는 개인층이지만 일일 로그가 아니다", () => {
    expect(touchesDailyLogPath(`${P}/memory.md`)).toBe(false);
    expect(touchesDailyLogPath(`${P}/todo.md`)).toBe(false);
  });

  it("W4 이름이 memory 인 스킬은 false", () => {
    expect(touchesDailyLogPath(`${P}/skills/memory/SKILL.md`)).toBe(false);
  });

  it("W5 집 직속 memory 만 — 하위의 같은 이름·다른 위치·접두사만 같은 이름은 false", () => {
    expect(touchesDailyLogPath(`${P}/work/memory/x.md`)).toBe(false);
    expect(touchesDailyLogPath("/tmp/memory/x.md")).toBe(false);
    expect(touchesDailyLogPath(`${P}/memoryx/a.md`)).toBe(false);
  });

  it("W6 관리 파일은 false", () => {
    expect(touchesDailyLogPath(`${P}/PROJECT.md`)).toBe(false);
  });
});

/**
 * 경로 정규식은 모듈 비공개다 (T-1281) — 판정 길은 표기를 접는 함수 하나뿐이어야 한다.
 * 정규식을 직접 `.test` 하면 `projects//alpha`·`projects/./alpha` 표기를 놓친다.
 */
describe("T-1281 경로 판정의 길은 함수 하나다", () => {
  const exported = Object.keys(writeGuard);

  it.each([
    "PRIVATE_FILE_RE", "MANAGED_FILE_RE", "SKILL_APPROVAL_RE", "SKILL_FILE_RE", "SKILL_TREE_RE", "DAILY_LOG_RE",
  ])("T-1281 경로 정규식 %s 는 모듈 밖에 보이지 않는다", (name) => {
    expect(exported).not.toContain(name);
  });

  it.each(["REPO_DOC_RE", "PROJECTS_SEGMENT"])("T-1281 범위 밖 %s 는 그대로 export 된다", (name) => {
    expect(exported).toContain(name);
  });

  it.each(["/home/u/.sponge/projects//alpha", "/home/u/.sponge/projects/./alpha", "/home/u/.sponge/projects/alpha/."])(
    "T-1281 표기 변형 %s 아래도 같은 판정이다",
    (root) => {
      expect(detectManagedFileTargetPath(`${root}/PROJECT.md`)).toEqual({ projectId: "alpha", file: "PROJECT.md" });
      expect(touchesSkillTreePath(`${root}/skills/s/SKILL.md`)).toBe(true);
      expect(touchesDailyLogPath(`${root}/memory/2026-07-06.md`)).toBe(true);
      expect(touchesPrivateFilePath(`${root}/todo.md`)).toBe(true);
    },
  );
});

/** 저장소 문서 판정의 왼쪽 경계 (T-1621) — 보호 집합(T-1592)과 같게 `=` 도 이름의 시작이다. */
describe("T-1621 detectRepoDocTargetPath — 왼쪽 경계 `=`", () => {
  it.each([
    ["of=CLAUDE.md", "CLAUDE.md"],
    ["--file=AGENTS.md", "AGENTS.md"],
    ["of=/repo/claude.md", "CLAUDE.md"],
  ])("T-1621 A1·A2 %s → %s", (word, file) => {
    expect(writeGuard.detectRepoDocTargetPath(word)).toEqual({ file });
  });

  it("T-1621 A3 `=` 가 든 경로도 저장소 문서로 읽는다 — 받아들인 과대 판정", () => {
    expect(writeGuard.detectRepoDocTargetPath("/a/b=CLAUDE.md")).toEqual({ file: "CLAUDE.md" });
  });

  it.each(["CLAUDE.md", "/repo/CLAUDE.md", "dir\\AGENTS.md"])("T-1621 A4 기존 꼴 %s 는 그대로 읽힌다", (word) => {
    expect(writeGuard.detectRepoDocTargetPath(word)).not.toBeNull();
  });

  it.each(["xCLAUDE.md", "my-CLAUDE.md", "a:CLAUDE.md", "CLAUDE.md.bak", "of=CLAUDE.mdx"])(
    "T-1621 A5·A6 경계는 `=` 말고는 넓어지지 않았다 — %s",
    (word) => {
      expect(writeGuard.detectRepoDocTargetPath(word)).toBeNull();
    },
  );
});
