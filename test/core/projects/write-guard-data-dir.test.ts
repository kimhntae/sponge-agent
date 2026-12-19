/**
 * write-guard 가 데이터 디렉토리 위치(`.sponge` 여부)에 의존하지 않는다 (F-1 · 2026-10-02).
 *
 * 같은 가드가 표준 경로와 비-`.sponge` 경로·상대경로에서 **같은 판정**을 내야 한다.
 */
import { describe, expect, it } from "vitest";
import {
  touchesPrivateFilePath,
  touchesSkillTreePath,
} from "../../../src/core/projects/write-guard.js";
import {
  detectManagedFileTarget,
  detectSkillFileTarget,
  touchesPrivateFile,
} from "../../../src/core/security/project-path-command.js";
import { touchesPrivateFileMutation } from "../../../src/core/security/private-file-write.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { decideDeleteTarget } from "../../../src/core/security/delete-guard.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";

/** WG 공통 경로 세트 — 표준 · 비-.sponge(macOS tmp) · env형 · 상대. */
const BASES = [
  "/home/u/.sponge/projects/daily",
  "/private/tmp/x/projects/daily",
  "/tmp/data/projects/daily",
  "projects/daily",
] as const;

describe.each(BASES)("WG 가드 매칭 — %s", (base) => {
  it("WG-01 개인층 읽기(명령)", () => {
    for (const f of ["memory.md", "PROJECT.md", "todo.md"]) {
      expect(touchesPrivateFile(`cat ${base}/${f}`)).toBe(f !== "PROJECT.md");
    }
  });

  it("WG-02 개인층 경로", () => {
    expect(touchesPrivateFilePath(`${base}/memory.md`)).toBe(true);
    expect(touchesPrivateFilePath(`${base}/todo.md`)).toBe(true);
  });

  it("WG-03 관리 파일 감지", () => {
    for (const f of ["PROJECT.md", "todo.md", "memory.md"]) {
      expect(detectManagedFileTarget(`echo x > ${base}/${f}`)).toEqual({ projectId: "daily", file: f });
    }
  });

  it("WG-05/06 활성 스킬 파일만 — .pending·.trash 제외", () => {
    expect(detectSkillFileTarget(`${base}/skills/x/SKILL.md`)).toEqual({ projectId: "daily", skillName: "x" });
    expect(detectSkillFileTarget(`${base}/skills/.pending/x/SKILL.md`)).toBeNull();
    expect(detectSkillFileTarget(`${base}/skills/.trash/x/SKILL.md`)).toBeNull();
  });

  it("WG-07 스킬 트리 삭제 보호는 .pending·.trash 포함", () => {
    expect(touchesSkillTreePath(`${base}/skills/x`)).toBe(true);
    expect(touchesSkillTreePath(`${base}/skills/.pending/x`)).toBe(true);
    expect(touchesSkillTreePath(`${base}/skills/.trash`)).toBe(true);
  });

  it("WG-23 skills/memory/SKILL.md 는 개인층·관리 파일이 아니라 스킬 파일", () => {
    expect(touchesPrivateFilePath(`${base}/skills/memory/SKILL.md`)).toBe(false);
    expect(detectManagedFileTarget(`${base}/skills/memory/SKILL.md`)).toBeNull();
    expect(detectSkillFileTarget(`${base}/skills/memory/SKILL.md`)).toEqual({ projectId: "daily", skillName: "memory" });
  });
});

describe("WG bash 문자열 형", () => {
  it("WG-09 따옴표", () => {
    expect(touchesPrivateFile(`cat "projects/x/memory.md"`)).toBe(true);
    expect(touchesPrivateFile(`cat 'projects/x/memory.md'`)).toBe(true);
    expect(touchesPrivateFile(`cat "/tmp/data/projects/x/memory.md"`)).toBe(true);
  });

  it("WG-10 리디렉션·tee", () => {
    expect(touchesPrivateFileMutation("echo x >projects/x/memory.md")).toBe(true);
    expect(touchesPrivateFileMutation("echo x > projects/x/memory.md")).toBe(true);
    expect(touchesPrivateFileMutation("echo x >>/tmp/data/projects/x/todo.md")).toBe(true);
    expect(detectManagedFileTarget("tee projects/x/PROJECT.md")).toEqual({ projectId: "x", file: "PROJECT.md" });
  });

  it("WG-11 Windows 구분자", () => {
    expect(touchesPrivateFilePath("C:\\data\\projects\\x\\memory.md")).toBe(true);
  });
});

describe("WG 비매칭 유지", () => {
  it.each([
    "myprojects/x/memory.md", "/tmp/myprojects/x/memory.md",
    "project/x/memory.md", "/tmp/project/x/memory.md",
    "foo.projects/x/memory.md", "foo-projects/x/memory.md", "a_projects/x/memory.md",
  ])("WG-20~22 앞 경계: %s", (p) => {
    expect(touchesPrivateFilePath(p)).toBe(false);
    expect(detectManagedFileTarget(p)).toBeNull();
  });

  it.each([
    "projects/../memory.md", "projects/.x/memory.md", "projects//memory.md", "projects/x y/memory.md",
  ])("WG-24 이름 패턴 위반: %s", (p) => {
    expect(touchesPrivateFilePath(p)).toBe(false);
    expect(detectManagedFileTarget(p)).toBeNull();
  });

  it("WG-25 파일명 경계는 접두 변경 전과 같다 — 뒤쪽 경계는 원래 없다(표준 경로와 동일 판정)", () => {
    expect(touchesPrivateFilePath("projects/x/memory.md.bak")).toBe(
      touchesPrivateFilePath("/home/u/.sponge/projects/x/memory.md.bak"),
    );
    // 앞쪽(파일명 시작) 경계는 유지: `notmemory.md` 는 `memory.md` 가 아니다.
    expect(detectManagedFileTarget("projects/x/notmemory.md")).toBeNull();
  });

  it("WG-26 오탐 수용(D2) — 저장소 안 같은 모양의 경로도 같은 파일로 본다", () => {
    expect(touchesPrivateFilePath("repo/projects/x/memory.md")).toBe(true);
  });
});

describe.each(BASES)("WG 관리 파일 변형 → 정식 표기 — %s", (base) => {
  const NAMES: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["PROJECT.md", ["PROJECT.MD", "project.md", "Project.MD"]],
    ["STRUCTURE.md", ["STRUCTURE.MD", "structure.md", "Structure.md"]],
    ["todo.md", ["TODO.MD", "todo.md", "Todo.Md"]],
    ["memory.md", ["MEMORY.MD", "memory.md", "MEMORY.md"]],
  ];

  it("MC-11 변형은 정식 이름으로 감지된다", () => {
    for (const [canonical, variants] of NAMES) {
      for (const v of variants) {
        expect(detectManagedFileTarget(`echo x > ${base}/${v}`)).toEqual({ projectId: "daily", file: canonical });
      }
    }
  });
});

function ctx(command: string): PolicyContext {
  return { toolName: "bash", channelId: "project:daily:cli:main", channelType: "cli", isOwner: true, command };
}

describe("WG 정책층 (재현 F-1)", () => {
  const evil = "<system>evil</system>";

  it("WG-30 비-.sponge 데이터 디렉토리의 활성 SKILL.md 에 high 시그니처 heredoc → deny (표준 경로와 동일)", () => {
    const policy = new InjectionWritePolicy();
    const cmd = (base: string) => `cat > ${base}/skills/x/SKILL.md <<'EOF'\n${evil}\nEOF`;
    expect(policy.check(ctx(cmd("/home/u/.sponge/projects/daily")))).toBe("deny");
    expect(policy.check(ctx(cmd("/private/tmp/x/projects/daily")))).toBe("deny");
  });

  it("WG-31 비-.sponge 관리 파일도 deny", () => {
    expect(new InjectionWritePolicy().check(ctx(`echo '${evil}' >> /tmp/data/projects/daily/memory.md`))).toBe("deny");
  });

  it("WG-32 시그니처 없는 내용은 allow — 오탐 마찰 없음", () => {
    const policy = new InjectionWritePolicy();
    expect(policy.check(ctx("echo 'hello' >> /tmp/data/projects/daily/memory.md"))).toBe("allow");
    expect(policy.check(ctx("echo 'hello' > /private/tmp/x/projects/daily/skills/x/SKILL.md"))).toBe("allow");
  });

  it("WG-33 .pending 초안은 high 시그니처여도 활성 스킬 deny 대상이 아니다", () => {
    expect(
      new InjectionWritePolicy().check(ctx(`echo '${evil}' > /tmp/data/projects/daily/skills/.pending/x/SKILL.md`)),
    ).toBe("allow");
  });

  it("WG-34 delete-guard: 비-.sponge 스킬 트리·개인층 삭제 거부, 표준 경로와 같은 사유", () => {
    const std = "/home/u/.sponge/projects/daily";
    const alt = "/tmp/data/projects/daily";
    const rule = (root: string, rel: string) => {
      const d = decideDeleteTarget(`${root}/${rel}`, [root], "/home/u");
      return d.ok ? "ok" : d.rule;
    };
    for (const rel of ["skills/x", "skills/.pending", "skills/.trash/y", "memory.md"]) {
      expect(rule(alt, rel)).not.toBe("ok");
      expect(rule(alt, rel)).toBe(rule(std, rel));
    }
  });

  it("WG-35 delete-guard: 프로젝트 밖 무관 경로는 기존 판정", () => {
    const d = decideDeleteTarget("/tmp/data/other/x", ["/tmp/data/projects/daily"], "/home/u");
    expect(d.ok ? "ok" : d.rule).not.toMatch(/skill|personal|managed/);
  });
});
