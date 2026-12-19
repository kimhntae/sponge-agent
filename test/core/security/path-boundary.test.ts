import { describe, it, expect } from "vitest";
import { decidePathAccess, isReadDenied, isWithin } from "../../../src/core/security/path-boundary.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const spec = makeSandboxSpec({
  denyReadPaths: ["/home/u/.ssh", "/home/u/.sponge/projects/other"],
});

describe("isWithin — 경계 문자 검사", () => {
  it("같은 경로는 하위로 본다", () => {
    expect(isWithin("/a/b", "/a/b")).toBe(true);
  });

  it("실제 하위 경로는 하위다", () => {
    expect(isWithin("/a/b/c/d.txt", "/a/b")).toBe(true);
  });

  /**
   * 단순 startsWith가 내는 오판. 이걸 놓치면 `/work/projectX`가 `/work/project`의
   * 하위로 취급돼 경계 밖 디렉토리에 쓰기가 허용된다.
   */
  it("접두사만 같은 형제 경로는 하위가 아니다", () => {
    expect(isWithin("/a/bc", "/a/b")).toBe(false);
    expect(isWithin("/work/projectX/secret", "/work/project")).toBe(false);
  });

  it("상위 경로는 하위가 아니다", () => {
    expect(isWithin("/a", "/a/b")).toBe(false);
  });

  it("`..`를 정규화한 뒤 판정한다", () => {
    expect(isWithin("/a/b/../c", "/a/b")).toBe(false);
    expect(isWithin("/a/b/c/../d", "/a/b")).toBe(true);
  });
});

describe("decidePathAccess — read (deny-list)", () => {
  it("거부 목록 밖은 허용한다", () => {
    expect(decidePathAccess([{ path: "/work/project/a.ts", mode: "read" }], spec).ok).toBe(true);
  });

  it("거부 목록 하위는 거부한다", () => {
    expect(decidePathAccess([{ path: "/home/u/.ssh/id_rsa", mode: "read" }], spec).ok).toBe(false);
  });

  it("거부 목록과 정확히 같은 경로도 거부한다", () => {
    expect(decidePathAccess([{ path: "/home/u/.ssh", mode: "read" }], spec).ok).toBe(false);
  });

  it("다른 프로젝트 디렉토리 읽기를 거부한다", () => {
    const decision = decidePathAccess(
      [{ path: "/home/u/.sponge/projects/other/memory.md", mode: "read" }],
      spec,
    );
    expect(decision.ok).toBe(false);
  });
});

/** 삭제는 쓰기 권한의 일종 — 쓰기 allowlist와 대조한다. 경계 안 보호 대상은 delete-guard 몫. */
describe("decidePathAccess — delete (쓰기 allowlist)", () => {
  it("쓰기 허용 경로 안의 삭제는 허용한다", () => {
    expect(decidePathAccess([{ path: "/work/project/tmp.txt", mode: "delete" }], spec).ok).toBe(true);
  });

  it("쓰기 허용 경로 밖의 삭제는 거부한다", () => {
    expect(decidePathAccess([{ path: "/etc/hosts", mode: "delete" }], spec).ok).toBe(false);
    expect(decidePathAccess([{ path: "/work/projectX/a", mode: "delete" }], spec).ok).toBe(false);
  });
});

describe("decidePathAccess — write (allowlist)", () => {
  it("허용 목록 하위는 허용한다", () => {
    expect(decidePathAccess([{ path: "/work/project/out.txt", mode: "write", content: ""  }], spec).ok).toBe(true);
  });

  it("허용 목록 밖은 거부한다", () => {
    expect(decidePathAccess([{ path: "/tmp/evil.txt", mode: "write", content: ""  }], spec).ok).toBe(false);
  });

  it("읽기는 허용되는 경로라도 쓰기는 allowlist를 따른다", () => {
    // /etc/hosts는 denyReadPaths에 없어 읽기는 통과하지만, writePaths 밖이라 쓰기는 거부다.
    expect(decidePathAccess([{ path: "/etc/hosts", mode: "read" }], spec).ok).toBe(true);
    expect(decidePathAccess([{ path: "/etc/hosts", mode: "write", content: ""  }], spec).ok).toBe(false);
  });
});

describe("decidePathAccess — 복수 경로", () => {
  it("하나라도 거부면 전체를 거부한다", () => {
    const decision = decidePathAccess(
      [
        { path: "/work/project/ok.ts", mode: "read" },
        { path: "/home/u/.ssh/id_rsa", mode: "read" },
      ],
      spec,
    );
    expect(decision.ok).toBe(false);
  });

  it("빈 배열은 이 함수의 관심사가 아니다 (정책이 먼저 거른다)", () => {
    expect(decidePathAccess([], spec).ok).toBe(true);
  });
});

/**
 * 쓰기 carve-out — allowlist **안**의 예외 (2026-09-18).
 *
 * 개인층(`memory.md`·`todo.md`·`memory/`)은 프로젝트 디렉토리 안이라, 순수 allowlist로는
 * "프로젝트는 쓰되 개인층은 못 쓴다"를 표현할 수 없었다. deny가 allow를 이기는 순서가
 * 이 축의 전부다 — 순서를 뒤집으면 개인층이 프로젝트 안이라는 이유로 통과한다.
 */
describe("decidePathAccess — 쓰기 carve-out", () => {
  const carved = makeSandboxSpec({
    denyWritePaths: ["/work/project/memory.md", "/work/project/memory"],
  });

  it("carve-out 대상 쓰기를 거부하고 사유를 밝힌다", () => {
    expect(
      decidePathAccess(
        [{ path: "/work/project/memory.md", mode: "write", content: "x" }],
        carved,
      ),
    ).toEqual({ ok: false, rule: "write-carved-out" });
  });

  it("carve-out 디렉토리 하위도 거부한다", () => {
    expect(
      decidePathAccess(
        [{ path: "/work/project/memory/2026-09-18.md", mode: "write", content: "x" }],
        carved,
      ),
    ).toEqual({ ok: false, rule: "write-carved-out" });
  });

  it("경계 안의 다른 파일은 그대로 허용된다", () => {
    expect(
      decidePathAccess(
        [{ path: "/work/project/PROJECT.md", mode: "write", content: "x" }],
        carved,
      ),
    ).toEqual({ ok: true });
  });

  it("경계 밖 쓰기는 다른 사유로 거부된다 — 둘을 섞으면 원인을 못 가린다", () => {
    expect(
      decidePathAccess([{ path: "/elsewhere/a.md", mode: "write", content: "x" }], carved),
    ).toEqual({ ok: false, rule: "write-outside" });
  });

  it("삭제도 쓰기 축이라 carve-out에 걸린다", () => {
    expect(
      decidePathAccess([{ path: "/work/project/memory.md", mode: "delete" }], carved),
    ).toEqual({ ok: false, rule: "write-carved-out" });
  });

  /** ⚠️ 개인층 **읽기**는 예약 실행에서도 열려 있어야 한다 (아침 브리핑의 근거). */
  it("읽기는 이 축을 보지 않는다", () => {
    expect(
      decidePathAccess([{ path: "/work/project/memory.md", mode: "read" }], carved),
    ).toEqual({ ok: true });
  });

  it("carve-out 경계 문자 오판이 없다", () => {
    expect(
      decidePathAccess(
        [{ path: "/work/project/memoryX.md", mode: "write", content: "x" }],
        carved,
      ),
    ).toEqual({ ok: true });
  });
});

/**
 * 데이터 디렉토리 봉인 — 좁은 규칙 승 (project-fs-boundary D-A3, 합격선 (a)).
 * D = dataDir, P = 현재 프로젝트, Q = 다른 프로젝트, H = 홈.
 */
describe("decidePathAccess — 읽기 재허용(allowReadPaths)", () => {
  const H = "/home/u";
  const D = `${H}/.sponge`;
  const P = `${D}/projects/daily`;
  const Q = `${D}/projects/news`;
  const sealed = makeSandboxSpec({
    writePaths: [P],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P, `${D}/skills`],
  });
  const read = (p: string, s: SandboxSpec = sealed) => decidePathAccess([{ path: p, mode: "read" }], s);
  const write = (p: string, s: SandboxSpec = sealed) => decidePathAccess([{ path: p, mode: "write", content: "" }], s);

  it("T-A1 집 안 읽기는 좁은 allow가 이긴다", () => {
    expect(read(`${P}/notes.md`)).toEqual({ ok: true });
  });

  it.each([
    "abc-123.jsonl",
    "sessions.json",
    "cron-jobs.json",
    "gateway.log",
    "projects.json",
    "hooks/x.sh",
  ])("T-A2 봉인 — D/%s 읽기 거부", (name) => {
    expect(read(`${D}/${name}`)).toEqual({ ok: false, rule: "read-denied" });
  });

  it("T-A3 다른 프로젝트는 읽기·쓰기 모두 거부", () => {
    expect(read(`${Q}/a.md`).ok).toBe(false);
    expect(write(`${Q}/a.md`).ok).toBe(false);
  });

  it("T-A4 skills는 읽기만 열린다", () => {
    expect(read(`${D}/skills/foo/SKILL.md`)).toEqual({ ok: true });
    expect(write(`${D}/skills/foo/SKILL.md`).ok).toBe(false);
  });

  it("T-A5 재허용 안의 더 좁은 deny가 이긴다", () => {
    const spec = { ...sealed, denyReadPaths: [...sealed.denyReadPaths, `${P}/secret`] };
    expect(read(`${P}/secret/k`, spec)).toEqual({ ok: false, rule: "read-denied" });
  });

  it("T-A6 같은 깊이면 거부", () => {
    expect(isReadDenied("/x/f", { denyReadPaths: ["/x"], allowReadPaths: ["/x"] })).toBe(true);
  });

  it("T-A7 접두 문자열만 같은 형제는 재허용에 매칭되지 않는다", () => {
    expect(read(`${D}/projects/daily-old/x`).ok).toBe(false);
  });

  it("T-A8 집 안 읽기·쓰기 회귀", () => {
    expect(read(`${P}/sub/x.txt`)).toEqual({ ok: true });
    expect(write(`${P}/sub/x.txt`)).toEqual({ ok: true });
  });

  it("T-A9 자격증명은 그대로 거부", () => {
    expect(read(`${H}/.ssh/id_rsa`).ok).toBe(false);
  });
});

describe("decidePathAccess — 셸 네트워크 축은 경로 판정과 무관하다 (PM-25)", () => {
  it("PM-25 PB-1 같은 경로 질의의 판정이 denyOutboundNetwork 와 무관하게 같다", () => {
    const queries: Parameters<typeof decidePathAccess>[0][] = [
      [{ path: "/work/project/a.ts", mode: "read" }],
      [{ path: "/work/project/a.ts", mode: "write", content: "x" }],
      [{ path: "/home/u/.ssh/id_rsa", mode: "read" }],
      [{ path: "/etc/hosts", mode: "delete" }],
    ];
    for (const q of queries) {
      const off = decidePathAccess(q, { ...spec, denyOutboundNetwork: false });
      const on = decidePathAccess(q, { ...spec, denyOutboundNetwork: true });
      expect(on).toEqual(off);
    }
  });
});

describe("PM-25 KR-2 isReadDenied — 프로젝트 폴더 안 memory.md", () => {
  const s = makeSandboxSpec({
    writePaths: ["/d/projects/a"],
    denyReadPaths: ["/d", "/d/projects/a/memory.md"],
    allowReadPaths: ["/d/projects/a"],
  });
  it("memory.md 만 거부되고 todo.md·일일 로그·일반 파일은 읽힌다", () => {
    expect(isReadDenied("/d/projects/a/memory.md", s)).toBe(true);
    expect(isReadDenied("/d/projects/a/todo.md", s)).toBe(false);
    expect(isReadDenied("/d/projects/a/memory/x.md", s)).toBe(false);
    expect(isReadDenied("/d/projects/a/notes/a.md", s)).toBe(false);
  });
});
