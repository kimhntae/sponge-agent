import { describe, it, expect } from "vitest";
import path from "node:path";
import { criticalPathRoots, decideDeleteTarget, isCriticalPath } from "../../../src/core/security/delete-guard.js";
import { DELETE_GUARD_DENY_REASON } from "../../../src/app/security/delete-guard-reasons.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import type { PathAccess } from "../../../src/contracts/security/path-access.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const HOME = "/home/u";
const PROJECT = "/home/u/.sponge/projects/daily";
const REPO = "/home/u/repo";
const ROOTS = [PROJECT, REPO];

/** 판정을 규칙 이름(또는 "ok")으로 평탄화한다 — 표 형태 단정용. */
function verdict(target: string, roots: readonly string[] = ROOTS, userHome: string = HOME): string {
  const decision = decideDeleteTarget(target, roots, userHome);
  return decision.ok ? "ok" : decision.rule;
}

describe("decideDeleteTarget — 허용", () => {
  it("DG-01: 작업 루트 안의 일반 파일", () => {
    expect(verdict(`${PROJECT}/scratch.txt`)).toBe("ok");
  });

  it("DG-02: 작업 루트 안의 일반 디렉토리", () => {
    expect(verdict(`${PROJECT}/out`)).toBe("ok");
    expect(verdict(`${REPO}/dist/cache`)).toBe("ok");
  });

  /** `.git` 판정은 세그먼트 정확 일치다 — 접두사가 같은 이름을 오탐하지 않는다. */
  it("DG-23: .gitignore·my.git은 .git이 아니다", () => {
    expect(verdict(`${REPO}/.gitignore`)).toBe("ok");
    expect(verdict(`${REPO}/my.git/x`)).toBe("ok");
    expect(verdict(`${REPO}/.github/workflows/ci.yml`)).toBe("ok");
  });

  /** 알려진 한계 고정: 하위에 무엇이 있는지는 IO 없이 알 수 없다. */
  it("DG-24: 임의 깊이 중첩 보호 대상은 잡지 못한다 (어휘적 판정)", () => {
    expect(verdict(`${REPO}/src`)).toBe("ok");
  });
});

describe("decideDeleteTarget — 작업 루트", () => {
  it("DG-03·04: 루트 자체는 거부", () => {
    expect(verdict(PROJECT)).toBe("sandbox-root");
    expect(verdict(REPO)).toBe("sandbox-root");
  });

  it("DG-05: 루트의 조상은 거부", () => {
    expect(verdict("/home/u/.sponge/projects")).toBe("root-ancestor");
    expect(verdict("/home/u")).toBe("root-ancestor");
  });

  it("DG-18: 비정규 루트도 정규화해 대조한다", () => {
    expect(verdict("/tmp/w", ["/tmp/w/sub/.."])).toBe("sandbox-root");
  });
});

describe("decideDeleteTarget — 보호 대상", () => {
  it("DG-06·07: .git 세그먼트는 위치 무관 거부", () => {
    expect(verdict(`${REPO}/.git/config`)).toBe("git");
    expect(verdict(`${REPO}/sub/.git`)).toBe("git");
  });

  it("DG-08·09: repo 문서는 거부", () => {
    expect(verdict(`${REPO}/docs/CLAUDE.md`)).toBe("repo-doc");
    expect(verdict(`${REPO}/AGENTS.md`)).toBe("repo-doc");
  });

  it("DG-10·11: 관리 파일은 거부", () => {
    expect(verdict(`${PROJECT}/PROJECT.md`)).toBe("managed");
    expect(verdict(`${PROJECT}/memory.md`)).toBe("personal-layer");
    expect(verdict(`${PROJECT}/todo.md`)).toBe("personal-layer");
  });

  it("DG-12: 일일 로그(memory/)는 거부", () => {
    expect(verdict(`${PROJECT}/memory/2026-09-11.md`)).toBe("daily-log");
  });

  it("WM-03 memory/logs/<date>.md 일일 로그 삭제는 거부된다 (일일 요약 D1)", () => {
    expect(verdict(`${PROJECT}/memory/logs/2026-10-17.md`)).toBe("daily-log");
  });

  it("WM-03 memory/summary/<date>.md 일일 요약 삭제는 거부된다 (일일 요약 D1)", () => {
    expect(verdict(`${PROJECT}/memory/summary/2026-10-17.md`)).toBe("daily-log");
  });

  /** 스킬 삭제는 `/skills delete` 명령 전용 — 초안·휴지통도 모델이 지울 수 없다. */
  it("DG-13·14·15: 스킬 트리 전체(활성·초안·루트)는 거부", () => {
    expect(verdict(`${PROJECT}/skills/naver-stock/SKILL.md`)).toBe("skill-tree");
    expect(verdict(`${PROJECT}/skills/.pending/x`)).toBe("skill-tree");
    expect(verdict(`${PROJECT}/skills`)).toBe("skill-tree");
  });

  /** 정규식은 `.sponge/projects/<id>/` 레이아웃에만 걸린다 — 그 밖의 루트는 고정 목록이 막는다. */
  it("DG-16·17: 레이아웃 밖 루트도 직속 보호 경로는 거부", () => {
    expect(verdict("/tmp/w/memory", ["/tmp/w"])).toBe("protected-child");
    expect(verdict("/tmp/w/skills/a.txt", ["/tmp/w"])).toBe("protected-child");
    expect(verdict("/tmp/w/PROJECT.md", ["/tmp/w"])).toBe("protected-child");
  });
});

/** 사용자가 격리를 끄면 writeRoots가 없다 — 세그먼트·패턴 규칙은 남아야 한다. */
describe("decideDeleteTarget — 격리 off (writeRoots 없음)", () => {
  it("DG-19·20·21: .git·repo 문서·관리 파일은 여전히 거부", () => {
    expect(verdict("/x/.git/HEAD", [])).toBe("git");
    expect(verdict("/x/CLAUDE.md", [])).toBe("repo-doc");
    expect(verdict("/x/.sponge/projects/p/PROJECT.md", [])).toBe("managed");
  });

  it("DG-22: 루트 기반 규칙은 비활성 (한계 고정)", () => {
    expect(verdict("/x/y/file.txt", [])).toBe("ok");
  });
});

/**
 * 명세 PM-14 결정 E — 치명 경로(`/`·루트 직속·홈·홈 직속) 삭제는 항상 거부, 예외 없음.
 * `roots: []`로 격리를 끈 상태에서 검증한다 — sandbox-root·root-ancestor(작업 루트 기반 규칙)가
 * 끼어들지 않아야 critical-path 규칙 자체를 단독으로 확인할 수 있다.
 */
describe("decideDeleteTarget — PM-14 치명 경로 (결정 E, 예외 없음)", () => {
  it("PM-14 루트 자신은 거부", () => {
    expect(verdict("/", [])).toBe("critical-path");
  });

  it("PM-14 루트 직속(/usr·/Applications)은 거부", () => {
    expect(verdict("/usr", [])).toBe("critical-path");
    expect(verdict("/Applications", [])).toBe("critical-path");
  });

  it("PM-14 홈 자신은 거부", () => {
    expect(verdict(HOME, [])).toBe("critical-path");
  });

  it("PM-14 홈 직속(~/Documents·~/Library)은 거부", () => {
    expect(verdict(`${HOME}/Documents`, [])).toBe("critical-path");
    expect(verdict(`${HOME}/Library`, [])).toBe("critical-path");
  });

  it("PM-14 홈 2단계 아래·무관한 절대경로 2단계는 걸리지 않는다", () => {
    expect(verdict(`${HOME}/Documents/x`, [])).toBe("ok");
    expect(verdict("/usr/local/x", [])).toBe("ok");
  });
});

/**
 * `isCriticalPath` — 규칙 3 을 뽑아낸 함수. 셸 판정(`critical-removal.ts`)이 같은 함수를 부르므로
 * "무엇이 치명 경로인가"는 한 곳에만 있다. 파일과 폴더를 가리지 않는다(홈 직속 파일도 치명 경로).
 */
describe("isCriticalPath — PM-14 치명 경로 판정의 공유", () => {
  const CRITICAL = ["/", "/usr", "/Applications", HOME, `${HOME}/Documents`, `${HOME}/a.log`];
  const ORDINARY = [`${HOME}/Documents/x`, "/usr/local", "/tmp/a/b"];

  it("PM-14 IC-01 루트·루트 직속·홈·홈 직속(파일 포함)은 치명 경로다", () => {
    for (const target of CRITICAL) expect(isCriticalPath(target, HOME), target).toBe(true);
  });

  it("PM-14 IC-02 두 단계 아래는 치명 경로가 아니다", () => {
    for (const target of ORDINARY) expect(isCriticalPath(target, HOME), target).toBe(false);
  });

  it("PM-14 IC-03 decideDeleteTarget 이 치명 경로로 거부하는 집합과 같다", () => {
    for (const target of [...CRITICAL, ...ORDINARY]) {
      expect(verdict(target, []) === "critical-path", target).toBe(isCriticalPath(target, HOME));
    }
  });

  it("T-1753 IC-04 커널이 받는 뿌리(criticalPathRoots)는 루트와 홈이고, 판정은 '뿌리이거나 뿌리 직계'와 같다", () => {
    const roots = criticalPathRoots(HOME);
    expect([...roots].sort()).toEqual(["/", HOME].sort());
    for (const target of [...CRITICAL, ...ORDINARY]) {
      expect(isCriticalPath(target, HOME), target).toBe(roots.includes(target) || roots.includes(path.dirname(target)));
    }
  });
});

describe("decideDeleteTarget — 구조 점검의 보관 폴더 (명세 WM-03·WM-04, run 20261014_project-structure-review §5 C2)", () => {
  it("WM-03 C2 보관 폴더는 옮기거나 지울 수 없다 — 집 루트의 archive 는 삭제가 거부된다", () => {
    expect(verdict(`${PROJECT}/archive`)).toBe("protected-child");
  });

  it("C2 이름이 비슷하거나 더 깊은 곳의 archive 는 이 규칙에 걸리지 않는다", () => {
    expect(verdict(`${PROJECT}/docs/archive`)).toBe("ok");
    expect(verdict(`${PROJECT}/archive.zip`)).toBe("ok");
    expect(verdict(`${PROJECT}/archive2`)).toBe("ok");
  });

  it("C7 대소문자만 다른 Archive 의 판정은 기존 뼈대 폴더(memory)의 대소문자 판정과 같다", () => {
    expect(verdict(`${PROJECT}/Archive`)).toBe(verdict(`${PROJECT}/Memory`));
    expect(verdict(`${PROJECT}/ARCHIVE`)).toBe(verdict(`${PROJECT}/MEMORY`));
  });
});

describe("decideDeleteTarget — 보관 폴더 안의 파일은 지울 수 없다 (명세 WM-03·WM-04, run 20261016_archive-delete-guard §5 AD-D)", () => {
  it("WM-04 AD-D1 보관된 파일의 삭제는 archived-content 로 거부된다 (F-4 재현 경로)", () => {
    expect(verdict(`${PROJECT}/archive/2026-10-16/docs/old-report-2.md`)).toBe("archived-content");
    expect(verdict(`${PROJECT}/archive/2026-10-19/a.txt`)).toBe("archived-content");
  });

  it("WM-04 AD-D2 보관 안의 폴더 삭제도 archived-content 다", () => {
    expect(verdict(`${PROJECT}/archive/2026-10-16`)).toBe("archived-content");
    expect(verdict(`${PROJECT}/archive/2026-10-16/docs`)).toBe("archived-content");
  });

  it("WM-03 AD-D3 보관 폴더 자신은 그대로 protected-child 다", () => {
    expect(verdict(`${PROJECT}/archive`)).toBe("protected-child");
  });

  it("AD-D4 이름이 비슷하거나 더 깊은 곳의 archive 는 이 규칙에 걸리지 않는다", () => {
    for (const target of [
      `${PROJECT}/docs/archive/a.md`,
      `${PROJECT}/archive2/a.md`,
      `${PROJECT}/archive.zip`,
      `${PROJECT}/my-archive/a.md`,
    ]) {
      expect(verdict(target), target).toBe("ok");
    }
  });

  it("AD-D5 memory/ 아래 어느 하위 폴더의 파일도 daily-log 다 (archived-content 가 아니다)", () => {
    expect(verdict(`${PROJECT}/memory/archive/2026-01-01.md`)).toBe("daily-log");
  });

  it("WM-03 소유자도 memory/distill/ 의 증류 기록과 memory/logs/ 의 로그를 지우지 못한다", () => {
    expect(verdict(`${PROJECT}/memory/distill/2026-10-18-090507.md`)).toBe("daily-log");
    expect(verdict(`${PROJECT}/memory/logs/2026-10-17.md`)).toBe("daily-log");
  });

  it("AD-D6 보관 안에 다른 뼈대 이름을 품은 경로도 거부된다", () => {
    expect(verdict(`${PROJECT}/archive/2026-10-16/skills/x/SKILL.md`)).not.toBe("ok");
  });

  it("AD-D7 대소문자만 다른 Archive 안쪽은 8번 규칙과 같은 대소문자 구분 비교라 이 규칙에 걸리지 않는다 (D6)", () => {
    expect(verdict(`${PROJECT}/Archive/2026-10-16/a.md`)).toBe("ok");
    expect(verdict(`${PROJECT}/Archive`)).toBe(verdict(`${PROJECT}/Memory`));
  });

  it("AD-D8 격리를 끄면 안쪽은 폴더 자신과 같은 종류로 판정된다 — 안쪽이 더 약하게 보호되지 않는다", () => {
    expect(verdict(`${PROJECT}/archive/2026-10-16/a.md`, []) === "ok").toBe(verdict(`${PROJECT}/archive`, []) === "ok");
  });
});

/**
 * 판정 불변 특성 테스트 (run 20261015_delete-guard-reason, 설계 §5 C-INV).
 * 이 표는 rule 분할 **이전** 코드(base)의 출력을 그대로 고정한 것이다 — `ok` 만 단언하고 rule 은 단언하지 않는다.
 * rule 이름이 바뀌어도 허용/거부 집합이 달라지면(특히 deny 가 allow 로 새면) 여기서 실패한다.
 */
describe("decideDeleteTarget — 판정 불변 (run 20261015_delete-guard-reason C-INV)", () => {
  // [경로, 격리 on(ISO_ROOTS) 에서 허용?, 격리 off(writeRoots 없음) 에서 허용?]
  const CORPUS: ReadonlyArray<readonly [string, boolean, boolean]> = [
    [`${PROJECT}/scratch.txt`, true, true],
    [`${PROJECT}/out`, true, true],
    [`${REPO}/dist/cache`, true, true],
    [`${REPO}/.gitignore`, true, true],
    [`${REPO}/my.git/x`, true, true],
    [`${REPO}/src`, true, true],
    [`${PROJECT}/memory/2026-09-11.md`, false, false],
    [`${PROJECT}/memory`, false, true],
    [`${PROJECT}/memory/archive/2026-01-01.md`, false, false],
    [`${PROJECT}/memory.md`, false, false],
    [`${PROJECT}/todo.md`, false, false],
    [`${PROJECT}/PROJECT.md`, false, false],
    [`${PROJECT}/STRUCTURE.md`, false, false],
    [`${PROJECT}/skills/naver-stock/SKILL.md`, false, false],
    [`${PROJECT}/skills/.pending/x`, false, false],
    [`${PROJECT}/skills`, false, false],
    [`${PROJECT}/skills/memory/SKILL.md`, false, false],
    [`${PROJECT}/Memory/2026-09-11.md`, false, false],
    [`${PROJECT}/MEMORY.md`, false, false],
    [`${PROJECT}/Skills/x/SKILL.md`, false, false],
    [`${PROJECT}/archive`, false, true],
    [`${PROJECT}/docs/archive`, true, true],
    [`${PROJECT}/work/memory/x.md`, true, true],
    [`${REPO}/.git/config`, false, false],
    [`${REPO}/docs/CLAUDE.md`, false, false],
    [`${REPO}/AGENTS.md`, false, false],
    [`${PROJECT}`, false, true],
    [`${REPO}`, false, false],
    [`/home/u/.sponge/projects`, false, true],
    [`/home/u`, false, false],
    [`/usr`, false, false],
    [`/home/u/Documents`, false, false],
    [`/home/u/Documents/x`, true, true],
    [`/tmp/w/memory`, true, true],
    [`/tmp/w/skills/a.txt`, true, true],
    [`/tmp/w/PROJECT.md`, true, true],
    [`/x/.sponge/projects/p/PROJECT.md`, false, false],
    [`/x/.sponge/projects/p/memory/a.md`, false, false],
    [`/x/y/file.txt`, true, true],
    [`/x/.git/HEAD`, false, false],
    [`/x/CLAUDE.md`, false, false],
  ];

  it("C-INV 격리 on — 허용/거부 집합이 base 와 같다", () => {
    for (const [target, okIso] of CORPUS) {
      expect(decideDeleteTarget(target, ROOTS, HOME).ok, target).toBe(okIso);
    }
  });

  it("C-INV 격리 off — 허용/거부 집합이 base 와 같다", () => {
    for (const [target, , okOff] of CORPUS) {
      expect(decideDeleteTarget(target, [], HOME).ok, target).toBe(okOff);
    }
  });
});

describe("decideDeleteTarget — rule 분할 (run 20261015_delete-guard-reason C1~C10)", () => {
  it("C2 memory 폴더 자체는 base 와 같다 — 격리 on 은 protected-child, off 는 허용", () => {
    expect(verdict(`${PROJECT}/memory`)).toBe("protected-child");
    expect(verdict(`${PROJECT}/memory`, [])).toBe("ok");
  });

  it("C1 보관 로그(memory 하위 더 깊은 파일)도 daily-log", () => {
    expect(verdict(`${PROJECT}/memory/archive/2026-01-01.md`)).toBe("daily-log");
  });

  it("C5 이름이 memory 인 스킬은 skill-tree 다 (개인층·일일 로그로 오분류되지 않는다)", () => {
    expect(verdict(`${PROJECT}/skills/memory/SKILL.md`)).toBe("skill-tree");
  });

  it("C6 격리 off 에서도 같은 분류", () => {
    const base = "/x/.sponge/projects/p";
    expect(verdict(`${base}/memory/a.md`, [])).toBe("daily-log");
    expect(verdict(`${base}/memory.md`, [])).toBe("personal-layer");
    expect(verdict(`${base}/skills/a/SKILL.md`, [])).toBe("skill-tree");
    expect(verdict(`${base}/PROJECT.md`, [])).toBe("managed");
  });

  it("C7 다른 rule 은 이번 분할이 건드리지 않는다", () => {
    expect(verdict(`${REPO}/.git/config`)).toBe("git");
    expect(verdict(`${REPO}/AGENTS.md`)).toBe("repo-doc");
    expect(verdict(PROJECT)).toBe("sandbox-root");
    expect(verdict("/home/u")).toBe("root-ancestor");
    expect(verdict(`${PROJECT}/archive`)).toBe("protected-child");
    expect(verdict("/usr", [])).toBe("critical-path");
  });
});

describe("T-1431 decideDeleteTarget — held 이름은 이 집에서만 사용자 것", () => {
  const OTHER = "/home/u/.sponge/projects/q";
  const held = { home: PROJECT, names: ["STRUCTURE.md"] };
  const heldVerdict = (target: string, roots: readonly string[] = ROOTS): string => {
    const decision = decideDeleteTarget(target, roots, HOME, held);
    return decision.ok ? "ok" : decision.rule;
  };

  it("D1 WM-03 PM-02 held 사용자 STRUCTURE.md 는 지울 수 있다", () => {
    expect(heldVerdict(`${PROJECT}/STRUCTURE.md`)).toBe("ok");
  });
  it("D2 held 폴더 아래도 지울 수 있다", () => {
    expect(heldVerdict(`${PROJECT}/STRUCTURE.md/sub/a.md`)).toBe("ok");
  });
  it("D3 WM-03 held 가 아닌 뼈대는 그대로 막힌다 — 사유도 같다", () => {
    for (const target of [`${PROJECT}/PROJECT.md`, `${PROJECT}/memory`, `${PROJECT}/memory/2026-10-01.md`, `${PROJECT}/skills/x/SKILL.md`]) {
      expect(heldVerdict(target)).toBe(verdict(target));
      expect(heldVerdict(target)).not.toBe("ok");
    }
  });
  it("D4 held 인자가 없으면 STRUCTURE.md 는 지금처럼 거부된다", () => {
    expect(verdict(`${PROJECT}/STRUCTURE.md`)).not.toBe("ok");
    expect(decideDeleteTarget(`${PROJECT}/STRUCTURE.md`, ROOTS, HOME)).toEqual(
      decideDeleteTarget(`${PROJECT}/STRUCTURE.md`, ROOTS, HOME, undefined),
    );
  });
  it("D5 다른 프로젝트의 STRUCTURE.md 는 거부된다", () => {
    expect(heldVerdict(`${OTHER}/STRUCTURE.md`, [...ROOTS, OTHER])).toBe(verdict(`${OTHER}/STRUCTURE.md`, [...ROOTS, OTHER]));
    expect(heldVerdict(`${OTHER}/STRUCTURE.md`, [...ROOTS, OTHER])).not.toBe("ok");
  });
  it("D6 집 아닌 쓰기 루트 아래 같은 이름은 지금과 같은 판정", () => {
    expect(heldVerdict(`${REPO}/STRUCTURE.md`)).toBe(verdict(`${REPO}/STRUCTURE.md`));
    expect(heldVerdict(`${REPO}/STRUCTURE.md`)).toBe("protected-child");
  });
  it("D7 이름과 무관한 규칙 1~5 는 held 를 넘겨도 그대로", () => {
    expect(heldVerdict(PROJECT)).toBe("sandbox-root");
    expect(heldVerdict(`${PROJECT}/.git`)).toBe("git");
    expect(heldVerdict(HOME)).toBe(verdict(HOME));
    expect(heldVerdict(`${PROJECT}/CLAUDE.md`)).toBe(verdict(`${PROJECT}/CLAUDE.md`));
    expect(heldVerdict(`${PROJECT}/STRUCTURE.md/.git/x`)).toBe("git");
  });
  it("D8 대소문자 다른 실제 철자도 held 로 본다", () => {
    expect(heldVerdict(`${PROJECT}/Structure.md`)).toBe("ok");
  });
});

describe("T-1771 decideDeleteTarget — 선언된 옮기기(moved)는 archived-content 만 연다", () => {
  const ruleOf = (target: string, roots: readonly string[], moved: boolean): string => {
    const decision = decideDeleteTarget(target, roots, HOME, undefined, moved);
    return decision.ok ? "ok" : decision.rule;
  };

  it.each([`${PROJECT}/archive/a.md`, `${PROJECT}/archive/2026-10/b.md`])(
    "MB-1·MB-2 %s 는 옮기기면 허용, 삭제면 archived-content 다",
    (target) => {
      expect(ruleOf(target, ROOTS, true)).toBe("ok");
      expect(ruleOf(target, ROOTS, false)).toBe("archived-content");
    },
  );

  const PROTECTED: readonly (readonly [string, string])[] = [
    ["sandbox-root", PROJECT],
    ["sandbox-root", REPO],
    ["root-ancestor", "/home/u/.sponge/projects"],
    ["critical-path", "/home/u/Documents"],
    ["git", `${REPO}/.git/config`],
    ["git", `${PROJECT}/archive/.git/config`],
    ["repo-doc", `${REPO}/AGENTS.md`],
    ["repo-doc", `${PROJECT}/archive/CLAUDE.md`],
    ["managed", `${PROJECT}/PROJECT.md`],
    ["managed", `${PROJECT}/STRUCTURE.md`],
    ["personal-layer", `${PROJECT}/memory.md`],
    ["daily-log", `${PROJECT}/memory/logs/2026-11-01.md`],
    ["daily-log", `${PROJECT}/memory/summary/2026-11-01.md`],
    ["skill-tree", `${PROJECT}/skills/x/SKILL.md`],
    ["protected-child", `${PROJECT}/archive`],
    ["protected-child", `${REPO}/memory/x.md`],
  ];

  it.each(PROTECTED)("MB-3 %s — %s 는 옮기기에도 같은 규칙으로 거부된다 (격리 off 도 같은 판정)", (rule, target) => {
    expect(ruleOf(target, ROOTS, false)).toBe(rule);
    expect(ruleOf(target, ROOTS, true)).toBe(rule);
    expect(ruleOf(target, [], true)).toBe(ruleOf(target, [], false));
  });

  it("MB-3 표가 archived-content 를 뺀 모든 규칙을 다룬다", () => {
    const covered = [...new Set(PROTECTED.map(([rule]) => rule))].sort();
    expect(covered).toEqual(Object.keys(DELETE_GUARD_DENY_REASON).filter((rule) => rule !== "archived-content").sort());
  });

  it("MB-3 겹친 루트 — 한 루트의 archive 안이어도 다른 루트의 보호 자리면 거부된다", () => {
    const inner = `${PROJECT}/archive/repo`;
    expect(ruleOf(`${inner}/memory/x.md`, [PROJECT, inner], true)).not.toBe("ok");
    expect(ruleOf(`${inner}/memory`, [PROJECT, inner], true)).toBe("protected-child");
    expect(ruleOf(`${inner}/notes/x.md`, [PROJECT, inner], true)).toBe("ok");
  });

  it("MB-4 승인한 밖 폴더의 archive 도 같고, 정책이 moved 를 판정까지 넘긴다", () => {
    const target = `${REPO}/archive/x`;
    expect(ruleOf(target, ROOTS, false)).toBe("archived-content");
    expect(ruleOf(target, ROOTS, true)).toBe("ok");
    const policy = new DeleteGuardPolicy(undefined, HOME);
    const check = (access: PathAccess): string => {
      const context: PolicyContext = {
        toolName: "any_tool",
        channelId: "c",
        channelType: "cli",
        isOwner: true,
        sandbox: makeSandboxSpec({ writePaths: ROOTS }),
        paths: [access],
      };
      return policy.check(context);
    };
    expect(check({ path: target, mode: "delete" })).toBe("deny");
    expect(check({ path: target, mode: "delete", moved: true })).not.toBe("deny");
    expect(check({ path: `${REPO}/archive`, mode: "delete", moved: true })).toBe("deny");
  });
});
