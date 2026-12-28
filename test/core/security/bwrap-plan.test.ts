import { describe, expect, it } from "vitest";
import path from "node:path";
import {
  buildBwrapPlan,
  describeBwrapUnsupported,
  wouldRebuild,
  type BwrapEnv,
  type BwrapPlan,
  type DirEntry,
  type PathKind,
} from "../../../src/core/security/bwrap-plan.js";
import { isReadDenied, isWithin } from "../../../src/core/security/path-boundary.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { effectiveAccess, type Access } from "../../helpers/bwrap-effect.js";

const H = "/home/u/proj";
const D = "/home/u/.sponge";
const AUX = "/tmp/sponge-bwrap-aux";

/** 가짜 파일시스템 — 키가 있는 경로만 존재하고, 폴더 목록은 바로 아래 키들이다. */
function envWith(existing: Record<string, "file" | "dir">, arch = "x64", auxDir = AUX): BwrapEnv {
  return {
    arch,
    auxDir,
    pathKind: (p: string): PathKind => existing[p] ?? "missing",
    listDir: (dir: string): DirEntry[] =>
      Object.entries(existing)
        .filter(([p]) => p !== dir && p.slice(0, p.lastIndexOf("/")) === dir)
        .map(([p, kind]) => ({ name: p.slice(p.lastIndexOf("/") + 1), kind })),
  };
}

/** 흔한 기존 경로 — 테스트마다 덧붙인다. */
const BASE: Record<string, "file" | "dir"> = {
  "/home": "dir",
  "/home/u": "dir",
  [H]: "dir",
  [D]: "dir",
};

function plan(spec: SandboxSpec, existing: Record<string, "file" | "dir"> = {}, arch = "x64", auxDir = AUX): BwrapPlan {
  const result = buildBwrapPlan(spec, envWith({ ...BASE, ...existing }, arch, auxDir));
  if (!result.ok) throw new Error(`unexpected refusal: ${describeBwrapUnsupported(result.error)}`);
  return result.plan;
}

const access = (p: BwrapPlan, target: string): Access => effectiveAccess(p.args, target);

describe("core/security/bwrap-plan — SandboxSpec → bubblewrap 계획", () => {
  it("P-1 바탕 인자: 루트 읽기 전용·dev·proc·네임스페이스 분리·부모 종료 시 종료·세션 분리·capability 제거", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H] }));
    // devpts 를 붙이는 `--dev` 는 쓰지 않는다 — 비-root bwrap 이 user namespace 를 중첩해 slirp4netns 가 못 들어간다.
    expect(p.args).not.toContain("--dev");
    const args = p.args.join(" ");
    for (const piece of [
      "--ro-bind / /",
      "--tmpfs /dev",
      "--dev-bind /dev/null /dev/null",
      "--tmpfs /dev/shm",
      "--proc /proc",
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--cap-drop ALL",
    ]) {
      expect(args).toContain(piece);
    }
    // 셸 argv 는 계획에 들어가지 않는다 — 스포너가 `--` 뒤에 그대로 붙인다.
    expect(p.args).not.toContain("--");
  });

  it("P-2 쓰기 허용 목록: 집 안 쓰기 ✓, 밖 쓰기 ✗, 밖 읽기 ✓", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H] }));
    expect(access(p, `${H}/a`)).toEqual({ read: true, write: true });
    expect(access(p, "/x")).toEqual({ read: true, write: false });
  });

  it("P-3 쓰기 carve-out(존재): memory.md 읽기 ✓ 쓰기 ✗, 다른 기존 파일·하위 폴더 안은 쓰기 ✓", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/memory.md`] }), {
      [`${H}/memory.md`]: "file",
      [`${H}/other`]: "file",
      [`${H}/notes`]: "dir",
    });
    expect(access(p, `${H}/memory.md`)).toEqual({ read: true, write: false });
    expect(access(p, `${H}/other`)).toEqual({ read: true, write: true });
    expect(access(p, `${H}/notes/new.md`)).toEqual({ read: true, write: true });
  });

  it("P-4 carve-out 은 깊이와 무관하게 이긴다 — 안쪽 쓰기 허용은 버려진다", () => {
    const p = plan(
      makeSandboxSpec({ writePaths: [H, `${H}/skills/x`], denyWritePaths: [`${H}/skills`] }),
      { [`${H}/skills`]: "dir", [`${H}/skills/x`]: "dir" },
    );
    expect(access(p, `${H}/skills/x`)).toEqual({ read: true, write: false });
    expect(access(p, `${H}/skills/x/f`)).toEqual({ read: true, write: false });
  });

  it("P-5 읽기 거부 폴더 + 재허용: 봉인은 목록 ✗(0111), 재허용 안은 읽힘, 다른 곳은 안 읽힘", () => {
    const p = plan(
      makeSandboxSpec({ writePaths: [H], denyReadPaths: [D], allowReadPaths: [`${D}/projects/p`] }),
      { [`${D}/projects`]: "dir", [`${D}/projects/p`]: "dir" },
    );
    expect(access(p, D).read).toBe(false);
    const i = p.args.indexOf(D);
    expect(p.args.slice(i - 3, i + 1)).toEqual(["--perms", "0111", "--tmpfs", D]);
    expect(p.args).toContain("--remount-ro");
    expect(access(p, `${D}/projects/p/f`)).toEqual({ read: true, write: false });
    expect(access(p, `${D}/projects/q/f`).read).toBe(false);
    expect(access(p, `${D}/state/x`).read).toBe(false);
  });

  it("P-6 같은 깊이는 거부가 이긴다", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyReadPaths: ["/x"], allowReadPaths: ["/x"] }), {
      "/x": "dir",
    });
    expect(access(p, "/x/f").read).toBe(false);
  });

  it("P-7 깊은 쪽이 이긴다 — 재허용 안의 더 깊은 거부", () => {
    const p = plan(
      makeSandboxSpec({ writePaths: [H], denyReadPaths: [D, `${D}/a/b`], allowReadPaths: [`${D}/a`] }),
      { [`${D}/a`]: "dir", [`${D}/a/b`]: "dir" },
    );
    expect(access(p, `${D}/a/f`).read).toBe(true);
    expect(access(p, `${D}/a/b/f`).read).toBe(false);
  });

  it("P-8 쓰기 루트 안의 읽기 거부 파일은 읽기·쓰기 모두 ✗ — 파일에는 마운트를 걸지 않고 아예 없다(D12)", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyReadPaths: [`${H}/memory.md`] }), {
      [`${H}/memory.md`]: "file",
    });
    expect(access(p, `${H}/memory.md`)).toEqual({ read: false, write: false });
    expect(p.args).not.toContain(`${H}/memory.md`);
  });

  it("D12 파일 규칙이 있는 폴더는 재구성된다 — 기존 항목은 제 상태로, 링크는 링크로, 새 항목은 못 만든다", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/PROJECT.md`] }), {
      [`${H}/PROJECT.md`]: "file",
      [`${H}/a.txt`]: "file",
      [`${H}/notes`]: "dir",
    });
    expect(p.rebuilt).toEqual([H]);
    const i = p.args.findIndex((a, k) => a === "--tmpfs" && p.args[k + 1] === H);
    expect(p.args.slice(i - 2, i + 2)).toEqual(["--perms", "0755", "--tmpfs", H]);
    expect(access(p, H)).toEqual({ read: true, write: false });
    expect(access(p, `${H}/PROJECT.md`)).toEqual({ read: true, write: false });
    expect(access(p, `${H}/a.txt`)).toEqual({ read: true, write: true });
    expect(access(p, `${H}/notes/x`)).toEqual({ read: true, write: true });
    expect(access(p, `${H}/brand-new.txt`)).toEqual({ read: false, write: false });
    expect(p.args).toContain("--remount-ro");

    const withLink = buildBwrapPlan(makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/PROJECT.md`] }), {
      ...envWith({ ...BASE, [`${H}/PROJECT.md`]: "file" }),
      listDir: () => [{ name: "PROJECT.md", kind: "file" }, { name: "out", kind: "symlink", target: "/etc" }],
    });
    expect(withLink.ok).toBe(true);
    if (withLink.ok) {
      const a = withLink.plan.args;
      const j = a.findIndex((x, k) => x === "--symlink" && a[k + 2] === `${H}/out`);
      expect(a.slice(j, j + 3)).toEqual(["--symlink", "/etc", `${H}/out`]);
    }
  });

  it("D12 폴더 규칙만 있는 소유자 프로젝트는 재구성하지 않는다(맨 위 새 파일 쓰기 ✓)", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/skills`] }), { [`${H}/skills`]: "dir" });
    expect(p.rebuilt).toEqual([]);
    expect(access(p, `${H}/brand-new.txt`)).toEqual({ read: true, write: true });
  });

  it("P-9 없는 개인층(todo.md·memory/)은 종류까지 맞게 만든 뒤 쓰기 ✗", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/todo.md`, `${H}/memory`] }));
    expect(p.create).toEqual(
      expect.arrayContaining([
        { path: `${H}/todo.md`, kind: "file" },
        { path: `${H}/memory`, kind: "dir" },
      ]),
    );
    expect(access(p, `${H}/todo.md`)).toEqual({ read: true, write: false });
    expect(access(p, `${H}/memory/logs/x`)).toEqual({ read: true, write: false });
  });

  it("P-10 없는 지시층 폴더(skills/)는 만든 뒤 쓰기 ✗", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/skills`] }));
    expect(p.create).toEqual([{ path: `${H}/skills`, kind: "dir" }]);
    expect(access(p, `${H}/skills/a/SKILL.md`).write).toBe(false);
  });

  it("P-11 없는 지시층 파일(PROJECT.md)은 만들지 않고 계획을 거부한다", () => {
    const result = buildBwrapPlan(
      makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/PROJECT.md`] }),
      envWith(BASE),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ reason: "missing-protected-path", path: `${H}/PROJECT.md` });
    expect(describeBwrapUnsupported(result.error)).toContain(`${H}/PROJECT.md`);
  });

  it("P-12 봉인 안의 없는 쓰기 루트(자기 공유 폴더)는 폴더로 만들고 쓰기 ✓", () => {
    const S = `${D}/shared/daily`;
    // resolver 는 자기 공유 폴더를 줄 때 공용 구역 읽기 재허용도 함께 준다(둘 다 outsideAskable).
    const p = plan(makeSandboxSpec({ writePaths: [H, S], denyReadPaths: [D], allowReadPaths: [`${D}/shared`] }), {
      [`${D}/shared`]: "dir",
    });
    expect(p.create).toEqual([{ path: S, kind: "dir" }]);
    expect(access(p, `${S}/note.md`)).toEqual({ read: true, write: true });
  });

  it("P-13 읽기 전용 바탕 아래 없는 읽기 거부 대상(~/.aws)은 만들지 않고 감시한다", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H], denyReadPaths: ["/home/u/.aws"] }));
    expect(p.create).toEqual([]);
    expect(p.watchMissing).toEqual(["/home/u/.aws"]);
  });

  it("P-14 bypass(broadWrite) 는 거부한다", () => {
    const result = buildBwrapPlan(
      makeSandboxSpec({
        writePaths: [H],
        denyUnlinkRoots: ["/"],
        broadWrite: { denyWrite: [], denyWriteSegments: [] },
      }),
      envWith(BASE),
    );
    expect(result).toEqual({ ok: false, error: { reason: "bypass" } });
  });

  it("P-15 네트워크: 무네트워크면 연결 없음 + seccomp, 게이트웨이 포트가 있으면 slirp4netns, 둘 다 자기 netns", () => {
    const none = plan(makeSandboxSpec({ writePaths: [H], denyOutboundNetwork: true, denyOutboundPorts: [18789] }));
    expect(none.network).toBe("none");
    expect(none.seccomp).not.toBeNull();
    expect(none.args).toContain("--unshare-all");
    expect(none.args).not.toContain("--share-net");

    const slirp = plan(makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789] }));
    expect(slirp.network).toBe("slirp4netns");
    expect(slirp.seccomp).toBeNull();
    expect(slirp.args).not.toContain("--share-net");

    const host = plan(makeSandboxSpec({ writePaths: [H] }));
    expect(host.network).toBe("host");
    expect(host.args).toContain("--share-net");
  });

  it("PM-27 R-2 조종 포트가 붙은 목록도 게이트웨이 하나일 때와 같은 계획 — 호스트 루프백 전체를 가린다", () => {
    const one = plan(makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789] }));
    const many = plan(makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789, 51001, 51002] }));
    expect(many.network).toBe("slirp4netns");
    expect(many.args).toEqual(one.args);
  });

  describe("좁힌 읽기 셸의 unix socket 필터 (T-1178 D5)", () => {
    const narrow = { denyRoots: [H], allowRoots: [] };

    it("PM-25 B-1 좁힌 읽기 + 네트워크 열림 → seccomp 필터가 있고 네트워크는 열린 형태다", () => {
      const p = plan(makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789], narrowRead: narrow }));
      expect(p.seccomp).not.toBeNull();
      expect(p.network).toBe("slirp4netns");
      expect(p.args).not.toContain("--share-net");
    });

    it("PM-25 B-2 좁힌 읽기 + 무네트워크 → seccomp 있음 · 연결 없음", () => {
      const p = plan(makeSandboxSpec({ writePaths: [H], denyOutboundNetwork: true, denyOutboundPorts: [18789], narrowRead: narrow }));
      expect(p.seccomp).not.toBeNull();
      expect(p.network).toBe("none");
    });

    it("B-3 소유자(좁힘 없음) + 네트워크 열림 → seccomp 없음", () => {
      const p = plan(makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789] }));
      expect(p.seccomp).toBeNull();
      expect(p.network).toBe("slirp4netns");
    });

    it("B-4 소유자 + 무네트워크 → seccomp 있음", () => {
      const p = plan(makeSandboxSpec({ writePaths: [H], denyOutboundNetwork: true, denyOutboundPorts: [18789] }));
      expect(p.seccomp).not.toBeNull();
    });

    it("PM-25 B-5 지원 밖 아키텍처의 좁힌 읽기 셸은 네트워크가 열려도 거부하고, 소유자 열린 셸은 계획이 나온다", () => {
      const narrowed = buildBwrapPlan(
        makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789], narrowRead: narrow }),
        envWith(BASE, "riscv64"),
      );
      expect(narrowed).toEqual({ ok: false, error: { reason: "unsupported-arch", arch: "riscv64" } });
      const owner = buildBwrapPlan(makeSandboxSpec({ writePaths: [H], denyOutboundPorts: [18789] }), envWith(BASE, "riscv64"));
      expect(owner.ok).toBe(true);
    });
  });

  it("P-16 지원 밖 아키텍처 + 무네트워크는 seccomp 없이 내지 않고 거부한다", () => {
    const result = buildBwrapPlan(
      makeSandboxSpec({ writePaths: [H], denyOutboundNetwork: true }),
      envWith(BASE, "riscv64"),
    );
    expect(result).toEqual({ ok: false, error: { reason: "unsupported-arch", arch: "riscv64" } });
  });

  it("스포너의 보조 폴더는 셸에게 가려진다(마지막 마운트)", () => {
    const p = plan(makeSandboxSpec({ writePaths: [H, "/tmp"] }), { "/tmp": "dir" });
    expect(access(p, `${AUX}/seccomp.bpf`).read).toBe(false);
    expect(access(p, `${AUX}/x`).write).toBe(false);
  });

  describe("T-2367 봉인 안의 보조 폴더", () => {
    const FILES = `${D}/state/sandbox-files`;
    const SEALED_AUX = `${FILES}/sponge-bwrap-a`;
    const expectUnseen = (p: BwrapPlan, aux: string): void => {
      expect(access(p, `${aux}/seccomp.bpf`)).toEqual({ read: false, write: false });
      expect(access(p, aux)).toEqual({ read: false, write: false });
    };

    it("PM-35 P1 봉인이 이미 가리므로 그 이름을 인자에 싣지 않는다", () => {
      const p = plan(makeSandboxSpec({ writePaths: [H, "/tmp"], denyReadPaths: [D], denyWritePaths: [D] }), { "/tmp": "dir" }, "x64", SEALED_AUX);
      expect(p.args.filter((arg) => arg.includes(FILES))).toEqual([]);
      expectUnseen(p, SEALED_AUX);
    });

    it("PM-25 P2 읽기를 좁힌 셸도 같고, 필터를 요구한다", () => {
      const spec = makeSandboxSpec({
        writePaths: [H], denyReadPaths: [D], denyWritePaths: [D], narrowRead: { denyRoots: ["/home/u"], allowRoots: [H] },
      });
      const p = plan(spec, {}, "x64", SEALED_AUX);
      expect(p.args.filter((arg) => arg.includes(FILES))).toEqual([]);
      expectUnseen(p, SEALED_AUX);
      expect(p.seccomp?.length).toBeGreaterThan(0);
    });

    it("P3 봉인 안에서 다시 열린 자리면 따로 가린다", () => {
      const open = `${D}/projects/a`;
      const aux = `${open}/sponge-bwrap-a`;
      const spec = makeSandboxSpec({ writePaths: [open], denyReadPaths: [D], allowReadPaths: [open] });
      const p = plan(spec, { [`${D}/projects`]: "dir", [open]: "dir" }, "x64", aux);
      expect(access(p, `${open}/x`)).toEqual({ read: true, write: true });
      expectUnseen(p, aux);
    });
  });

  it("P-AX 축 소진 — 꺼내지 않은 축이 남으면 컴파일되지 않는 형태를 bwrap 계획도 쓴다", () => {
    // 계획 함수가 모든 축을 소비한다는 것은 typecheck 가 증명한다(assertAllAxesConsumed). 여기서는 새 축이
    // 생겨도 런타임 결과가 바뀌지 않는다는 것만 본다 — 모르는 키는 무시되지 않고 컴파일에서 막힌다.
    const spec = makeSandboxSpec({ writePaths: [H] });
    // @ts-expect-error — `newAxis` is not part of SandboxSpec.
    const withExtra: SandboxSpec = { ...spec, newAxis: ["/b"] };
    expect(withExtra.writePaths).toEqual([H]);
  });
});

describe("P-EQ 오라클 대조 — 효과가 spec 의미와 같다", () => {
  const P2 = `${D}/projects/p2`;
  const S = `${D}/shared/p`;
  const probes = [
    H,
    `${H}/a.txt`,
    `${H}/memory.md`,
    `${H}/todo.md`,
    `${H}/memory/logs/x`,
    `${H}/PROJECT.md`,
    `${H}/skills/a/SKILL.md`,
    `${H}/notes/n.md`,
    D,
    `${D}/state/sessions.json`,
    `${D}/config/x`,
    `${D}/projects/p/f`,
    `${P2}/f`,
    `${S}/n.md`,
    `${D}/shared/other/n.md`,
    `${D}/shared/USER.md`,
    "/home/u/.ssh/id",
    "/home/u/.aws/credentials",
    "/home/u/docs/x",
    "/home/u/out/y",
    "/tmp/t",
    "/etc/passwd",
  ];
  const existing: Record<string, "file" | "dir"> = {
    [`${H}/memory.md`]: "file",
    [`${H}/todo.md`]: "file",
    [`${H}/memory`]: "dir",
    [`${H}/PROJECT.md`]: "file",
    [`${H}/STRUCTURE.md`]: "file",
    [`${H}/skills`]: "dir",
    [`${D}/shared`]: "dir",
    [`${D}/shared/USER.md`]: "file",
    [`${D}/projects`]: "dir",
    [P2]: "dir",
    [`${D}/projects/p`]: "dir",
    [`${D}/state`]: "dir",
    [`${D}/config`]: "dir",
    "/home/u/.ssh": "dir",
    "/home/u/out": "dir",
    "/tmp": "dir",
  };
  const personal = [`${H}/memory.md`, `${H}/todo.md`, `${H}/memory`];
  const instruction = [`${H}/PROJECT.md`, `${H}/STRUCTURE.md`, `${H}/skills`];
  const common = {
    denyReadPaths: [D, "/home/u/.ssh", "/home/u/.aws"],
    allowReadPaths: [H.startsWith(D) ? H : `${D}/projects/p`],
  };
  const cases: Record<string, SandboxSpec> = {
    owner: makeSandboxSpec({
      writePaths: [H, S, "/tmp"],
      denyWritePaths: [`${D}/config`, `${D}/state`, `${D}/shared/USER.md`],
      denyReadPaths: common.denyReadPaths,
      allowReadPaths: [...common.allowReadPaths, `${D}/shared`],
      denyOutboundPorts: [18789],
    }),
    thirdParty: makeSandboxSpec({
      writePaths: [H],
      denyWritePaths: [...personal, ...instruction, `${D}/config`, `${D}/state`, `${D}/shared/USER.md`],
      denyReadPaths: common.denyReadPaths,
      allowReadPaths: common.allowReadPaths,
      denyOutboundPorts: [18789],
      denyOutboundNetwork: true,
    }),
    scheduled: makeSandboxSpec({
      writePaths: [H, S, "/tmp"],
      denyWritePaths: [...personal, ...instruction, `${D}/config`, `${D}/state`, `${D}/shared/USER.md`],
      denyReadPaths: [...common.denyReadPaths, ...personal, `${D}/shared/USER.md`],
      allowReadPaths: [...common.allowReadPaths, `${D}/shared`],
      denyOutboundPorts: [18789],
      denyOutboundNetwork: true,
    }),
    sharedOnly: makeSandboxSpec({
      writePaths: [H, S],
      denyReadPaths: [D],
      allowReadPaths: [`${D}/shared`],
    }),
    tempZone: makeSandboxSpec({ writePaths: [H, "/tmp"], denyReadPaths: [D] }),
    grant: makeSandboxSpec({
      writePaths: [H, "/home/u/out"],
      denyReadPaths: [D, "/home/u/.ssh"],
      allowReadPaths: [`${D}/projects/p`],
    }),
  };

  const oracle = (spec: SandboxSpec, target: string): Access => {
    const read = !isReadDenied(target, spec);
    const writeAllowed =
      !spec.denyWritePaths.some((c) => isWithin(target, c)) && spec.writePaths.some((w) => isWithin(target, w));
    return { read, write: writeAllowed };
  };
  /** 마운트가 "쓰기만"을 못 내서 엄격해지는 칸(§3) — 읽기 거부 ∩ 쓰기 허용. */
  const stricterCell = (spec: SandboxSpec, target: string): boolean => {
    const o = oracle(spec, target);
    return !o.read && o.write;
  };

  for (const [name, spec] of Object.entries(cases)) {
    it(`${name}: 탐침 ${probes.length}개 × {read, write}`, () => {
      const result = buildBwrapPlan(spec, envWith({ ...BASE, ...existing }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      for (const target of probes) {
        const expected = oracle(spec, target);
        const got = access(result.plan, target);
        // 아직 없는 경로(D4③): 셸이 만들 수 없고, 생기면 셸이 다시 뜬다 — 감시 목록에 있어야 한다.
        if (!expected.read && result.plan.watchMissing.some((w) => isWithin(target, w))) continue;
        // D12: 재구성한 폴더 바로 아래의 **없는** 항목은 새로 만들 수 없다 — 대가로 받아들인 칸.
        // 재구성한 폴더 자신은 목록은 보이지만 새 항목을 받지 않는다 — 같은 대가.
        if (result.plan.rebuilt.includes(target)) {
          expect({ target, got }).toEqual({ target, got: { read: expected.read, write: false } });
          continue;
        }
        // 재구성 폴더 바로 아래 항목(그 경로의 첫 칸)이 없으면, 그 아래 무엇이든 새로 만들 수 없다.
        const newUnderRebuilt = result.plan.rebuilt.some((dir) => {
          if (!isWithin(target, dir) || target === dir) return false;
          const first = `${dir}/${target.slice(dir.length + 1).split("/")[0]}`;
          return !(first in existing) && !(first in BASE) && !result.plan.create.some((c) => c.path === first);
        });
        if (newUnderRebuilt) {
          expect({ target, got }).toEqual({ target, got: { read: false, write: false } });
          continue;
        }
        if (stricterCell(spec, target)) {
          expect({ target, got }).toEqual({ target, got: { read: false, write: false } });
        } else {
          expect({ target, got }).toEqual({ target, got: expected });
        }
      }
    });
  }
});

describe("D12 파일 규칙의 부모 폴더 재구성 (P-17~P-23)", () => {
  const P = "/home/u/p";

  it("P-17 재구성: 항목은 제 상태로, 링크는 링크로, 읽기 거부 파일은 없고, 새 항목은 못 만든다", () => {
    const existing: Record<string, "file" | "dir"> = {
      [P]: "dir",
      [`${P}/a.md`]: "file",
      [`${P}/b.md`]: "file",
      [`${P}/sub`]: "dir",
      [`${P}/sec.md`]: "file",
    };
    const result = buildBwrapPlan(
      makeSandboxSpec({ writePaths: [P], denyWritePaths: [`${P}/a.md`], denyReadPaths: [`${P}/sec.md`] }),
      {
        ...envWith({ ...BASE, ...existing }),
        listDir: (dir) =>
          dir === P
            ? [
                { name: "a.md", kind: "file" },
                { name: "b.md", kind: "file" },
                { name: "sub", kind: "dir" },
                { name: "ln", kind: "symlink", target: "sub" },
                { name: "sec.md", kind: "file" },
              ]
            : [],
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const p = result.plan;
    expect(p.rebuilt).toEqual([P]);
    expect(access(p, `${P}/a.md`)).toEqual({ read: true, write: false });
    expect(access(p, `${P}/b.md`)).toEqual({ read: true, write: true });
    expect(access(p, `${P}/sub/x`)).toEqual({ read: true, write: true });
    expect(access(p, `${P}/sec.md`)).toEqual({ read: false, write: false });
    expect(access(p, `${P}/new`)).toEqual({ read: false, write: false });
    const j = p.args.findIndex((x, k) => x === "--symlink" && p.args[k + 2] === `${P}/ln`);
    expect(p.args.slice(j, j + 3)).toEqual(["--symlink", "sub", `${P}/ln`]);
    // 재구성 폴더 안에 놓인 이름 = 연결된 항목들(읽기 거부 파일 제외)
    const placed = new Set<string>();
    for (let i = 0; i < p.args.length; i++) {
      const a = p.args[i];
      if (a === "--bind" || a === "--ro-bind" || a === "--symlink") {
        const dest = p.args[i + 2]!;
        if (path.dirname(dest) === P) placed.add(path.basename(dest));
        i += 2;
      }
    }
    expect([...placed].sort()).toEqual(["a.md", "b.md", "ln", "sub"]);
    expect(p.unbound).toEqual([`${P}/sec.md`]);
  });

  it("P-18 불변식: 파일 대상 bind 는 언제나 같은 계획에서 먼저 재구성된 폴더 위에 걸린다", () => {
    const H2 = "/home/u/proj";
    const existing: Record<string, "file" | "dir"> = {
      [`${H2}/memory.md`]: "file",
      [`${H2}/todo.md`]: "file",
      [`${H2}/PROJECT.md`]: "file",
      [`${H2}/STRUCTURE.md`]: "file",
      [`${H2}/memory`]: "dir",
      [`${H2}/skills`]: "dir",
      [`${H2}/a.txt`]: "file",
      "/home/u/.netrc": "file",
      "/home/u/.claude.json": "file",
      "/home/u/.bashrc": "file",
    };
    const specs = [
      makeSandboxSpec({
        writePaths: [H2],
        denyWritePaths: [`${H2}/memory.md`, `${H2}/todo.md`, `${H2}/PROJECT.md`, `${H2}/STRUCTURE.md`, `${H2}/skills`],
        denyReadPaths: [`${H2}/memory.md`, `${H2}/todo.md`, `${H2}/memory`, "/home/u/.netrc", "/home/u/.claude.json"],
        denyOutboundNetwork: true,
      }),
      makeSandboxSpec({ writePaths: [H2], denyReadPaths: ["/home/u/.netrc", "/home/u/.claude.json"] }),
    ];
    for (const spec of specs) {
      const result = buildBwrapPlan(spec, envWith({ ...BASE, ...existing }));
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      const tmpfsSeen = new Set<string>();
      const args = result.plan.args;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--tmpfs") tmpfsSeen.add(args[i + 1]!);
        if (args[i] === "--bind" || args[i] === "--ro-bind") {
          const dest = args[i + 2]!;
          if (existing[dest] === "file") {
            expect({ dest, parentRebuilt: tmpfsSeen.has(path.dirname(dest)) }).toEqual({ dest, parentRebuilt: true });
          }
          i += 2;
        }
      }
    }
  });

  it("P-19 소유자: 프로젝트는 재구성되지 않고(맨 위 새 파일 ✓), 홈 맨 위는 재구성된다(~/.netrc 없음, ~/new ✗)", () => {
    const H2 = "/home/u/proj";
    const p = plan(makeSandboxSpec({ writePaths: [H2], denyReadPaths: ["/home/u/.netrc", "/home/u/.claude.json"] }), {
      [`${H2}/memory.md`]: "file",
      "/home/u/.netrc": "file",
      "/home/u/.claude.json": "file",
    });
    expect(p.rebuilt).toEqual(["/home/u"]);
    expect(access(p, `${H2}/new`)).toEqual({ read: true, write: true });
    expect(access(p, `${H2}/memory.md`)).toEqual({ read: true, write: true });
    expect(access(p, "/home/u/new")).toEqual({ read: false, write: false });
    expect(access(p, "/home/u/.netrc").read).toBe(false);
  });

  it("P-20 예약 실행: 개인층 없음 · memory/ 목록 ✗ · PROJECT.md ro · skills/ ✗ · 하위 폴더 ✓ · 맨 위 새 항목 ✗", () => {
    const H2 = "/home/u/proj";
    const personal = [`${H2}/memory.md`, `${H2}/todo.md`, `${H2}/memory`];
    const p = plan(
      makeSandboxSpec({
        writePaths: [H2],
        denyWritePaths: [...personal, `${H2}/PROJECT.md`, `${H2}/STRUCTURE.md`, `${H2}/skills`],
        denyReadPaths: personal,
        denyOutboundNetwork: true,
      }),
      {
        [`${H2}/memory.md`]: "file",
        [`${H2}/todo.md`]: "file",
        [`${H2}/memory`]: "dir",
        [`${H2}/PROJECT.md`]: "file",
        [`${H2}/STRUCTURE.md`]: "file",
        [`${H2}/skills`]: "dir",
        [`${H2}/notes`]: "dir",
      },
    );
    expect(p.rebuilt).toEqual([H2]);
    expect(access(p, `${H2}/memory.md`).read).toBe(false);
    expect(access(p, `${H2}/todo.md`).read).toBe(false);
    expect(access(p, `${H2}/memory`).read).toBe(false);
    expect(access(p, `${H2}/PROJECT.md`)).toEqual({ read: true, write: false });
    expect(access(p, `${H2}/skills/a/SKILL.md`).write).toBe(false);
    expect(access(p, `${H2}/notes/x`)).toEqual({ read: true, write: true });
    expect(access(p, `${H2}/new`).write).toBe(false);
  });

  it("P-22 소켓·FIFO 는 원래보다 넓게 열리지 않고, 더 깊은 폴더 규칙 대상은 그 규칙대로", () => {
    const result = buildBwrapPlan(
      makeSandboxSpec({ writePaths: [], denyWritePaths: [`${P}/a.md`], denyReadPaths: [`${P}/x`] }),
      {
        ...envWith({ ...BASE, [P]: "dir", [`${P}/a.md`]: "file", [`${P}/x`]: "dir" }),
        listDir: (dir) =>
          dir === P
            ? [
                { name: "a.md", kind: "file" },
                { name: "sock", kind: "other" },
                { name: "fifo", kind: "other" },
                { name: "x", kind: "dir" },
              ]
            : [],
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const p = result.plan;
    // P 는 쓰기 루트가 아니다 — 소켓·FIFO 는 읽기 전용으로만 다시 연결된다.
    expect(access(p, `${P}/sock`).write).toBe(false);
    expect(access(p, `${P}/fifo`).write).toBe(false);
    const i = p.args.findIndex((a, k) => a === "--tmpfs" && p.args[k + 1] === `${P}/x`);
    expect(p.args.slice(i - 2, i + 2)).toEqual(["--perms", "0111", "--tmpfs", `${P}/x`]);
  });

  it("P-23 중첩: 홈 재구성 + 그 아래 봉인 + 그 안 재허용된 예약 실행 프로젝트(재구성)", () => {
    const S = "/home/u/.sponge";
    const H2 = `${S}/projects/p`;
    const personal = [`${H2}/memory.md`, `${H2}/todo.md`, `${H2}/memory`];
    const p = plan(
      makeSandboxSpec({
        writePaths: [H2],
        denyWritePaths: [...personal, `${H2}/PROJECT.md`, `${H2}/skills`],
        denyReadPaths: [S, "/home/u/.netrc", ...personal],
        allowReadPaths: [H2],
        denyOutboundNetwork: true,
      }),
      {
        [S]: "dir",
        [`${S}/projects`]: "dir",
        [`${S}/state`]: "dir",
        [H2]: "dir",
        [`${H2}/memory.md`]: "file",
        [`${H2}/todo.md`]: "file",
        [`${H2}/memory`]: "dir",
        [`${H2}/PROJECT.md`]: "file",
        [`${H2}/skills`]: "dir",
        [`${H2}/notes`]: "dir",
        "/home/u/.netrc": "file",
      },
    );
    expect(p.rebuilt).toEqual(["/home/u", H2]);
    expect(access(p, `${H2}/PROJECT.md`)).toEqual({ read: true, write: false });
    expect(access(p, `${H2}/notes/x`)).toEqual({ read: true, write: true });
    expect(access(p, `${S}/state/x`).read).toBe(false);
    expect(access(p, "/home/u/new").write).toBe(false);
    // 봉인과 재허용 사이의 길(`projects/`)은 목록 ✗
    expect(access(p, `${S}/projects`).read).toBe(false);
  });

  it("wouldRebuild: 파일 규칙을 바로 품은 폴더만 재구성된다 (F6 — 폴더 승인 후보에서 뺀다)", () => {
    const spec = makeSandboxSpec({ writePaths: [H], denyReadPaths: ["/home/u/.netrc", "/home/u/.ssh"] });
    const isDir = (p: string): boolean => p === "/home/u/.ssh";
    expect(wouldRebuild("/home/u", spec, isDir)).toBe(true);
    expect(wouldRebuild("/home/u/work", spec, isDir)).toBe(false);
    const dirsOnly = makeSandboxSpec({ writePaths: [H], denyReadPaths: ["/home/u/.ssh"] });
    expect(wouldRebuild("/home/u", dirsOnly, isDir)).toBe(false);
  });
});

/**
 * `/proc` 아래 규칙 경로는 마운트하지 않는다 — 셸은 `--proc /proc` 으로 자기 procfs 를 새로 받으므로 호스트의
 * `/proc/<pid>` 를 그 위에 둘 수 없다(run 20261103_t316-proc-self §5 B1~B4, T-316 F-1 `Can't mkdir`).
 */
describe("T-316 /proc 아래 규칙은 계획에서 빠진다 (B1~B4)", () => {
  const PROC_FS: Record<string, "file" | "dir"> = {
    "/proc": "dir",
    "/proc/12345": "dir",
    "/proc/12345/status": "file",
    "/proc/self": "dir",
    "/proc/self/status": "file",
  };
  const baseSpec = { writePaths: [H], denyReadPaths: [D], allowReadPaths: [H] };
  const without = (): BwrapPlan => plan(makeSandboxSpec(baseSpec), PROC_FS);
  /** `target` 을 대상으로 한 op 가 있는가 — `--proc /proc` 의 `/proc` 은 세지 않는다. */
  const mountsOn = (p: BwrapPlan, target: string): boolean =>
    p.args.some((arg, i) => arg === target && !(arg === "/proc" && p.args[i - 1] === "--proc"));
  const procCount = (p: BwrapPlan): number =>
    p.args.filter((arg, i) => arg === "--proc" && p.args[i + 1] === "/proc").length;

  it("B1 쓰기 규칙 /proc/12345 를 더해도 계획이 그 규칙 없는 계획과 같다", () => {
    const p = plan(makeSandboxSpec({ ...baseSpec, writePaths: [H, "/proc/12345"] }), PROC_FS);
    expect(p.args).toEqual(without().args);
    expect(procCount(p)).toBe(1);
    expect(mountsOn(p, "/proc/12345")).toBe(false);
  });

  it("B2 파일 쓰기 규칙 /proc/12345/status 도 같다 — /proc/12345 가 D12 재구성 대상이 되지 않는다", () => {
    const p = plan(makeSandboxSpec({ ...baseSpec, writePaths: [H, "/proc/12345/status"] }), PROC_FS);
    expect(p.args).toEqual(without().args);
    expect(mountsOn(p, "/proc/12345")).toBe(false);
    expect(mountsOn(p, "/proc/12345/status")).toBe(false);
  });

  it("B3 읽기 규칙 /proc/self/status · 규칙 /proc 자신도 계획을 바꾸지 않고 거부도 없다", () => {
    const specs = [
      makeSandboxSpec({ ...baseSpec, allowReadPaths: [H, "/proc/self/status"] }),
      makeSandboxSpec({ ...baseSpec, writePaths: [H, "/proc"] }),
      makeSandboxSpec({ ...baseSpec, denyReadPaths: [D, "/proc"] }),
    ];
    for (const spec of specs) {
      const result = buildBwrapPlan(spec, envWith({ ...BASE, ...PROC_FS }));
      expect(result.ok, JSON.stringify(spec)).toBe(true);
      if (result.ok) {
        expect(result.plan.args, JSON.stringify(spec)).toEqual(without().args);
        expect(procCount(result.plan)).toBe(1);
      }
    }
  });

  it("B4 경계: 쓰기 규칙 /procx/a 는 지금처럼 마운트된다 — 제외는 접두사 매칭이 아니다", () => {
    const existing = { ...PROC_FS, "/procx": "dir" as const, "/procx/a": "dir" as const };
    const p = plan(makeSandboxSpec({ ...baseSpec, writePaths: [H, "/procx/a"] }), existing);
    expect(p.args).not.toEqual(plan(makeSandboxSpec(baseSpec), existing).args);
    expect(mountsOn(p, "/procx/a")).toBe(true);
    expect(access(p, "/procx/a/f")).toEqual({ read: true, write: true });
  });

});

describe("T-879 임시 구역 폴더 자체의 삭제·이동 방어 — denyUnlinkPaths 는 자기 mount 를 갖는다", () => {
  const bindsOf = (p: BwrapPlan, target: string): number =>
    p.args.filter((a, i) => a === "--bind" && p.args[i + 1] === target && p.args[i + 2] === target).length;
  const nested = { "/tmp": "dir", "/tmp/s": "dir", "/tmp/other": "dir" } as const;

  it("PM-23 U-1 쓰기 루트 안에 중첩한 구역은 자기 --bind 를 정확히 1개 낸다", () => {
    const p = plan(makeSandboxSpec({ writePaths: ["/tmp", "/tmp/s"], denyUnlinkPaths: ["/tmp", "/tmp/s"] }), nested);
    expect(bindsOf(p, "/tmp/s")).toBe(1);
    expect(bindsOf(p, "/tmp")).toBe(1);
  });

  it("U-2 구역이 아닌 하위 폴더는 mount 를 갖지 않는다", () => {
    const p = plan(makeSandboxSpec({ writePaths: ["/tmp", "/tmp/s"], denyUnlinkPaths: ["/tmp", "/tmp/s"] }), nested);
    expect(p.args).not.toContain("/tmp/other");
  });

  it("U-3 denyUnlinkPaths 에 없는 중첩 쓰기 루트는 이전처럼 생략된다", () => {
    const p = plan(makeSandboxSpec({ writePaths: ["/tmp", "/tmp/s"], denyUnlinkPaths: ["/tmp"] }), nested);
    expect(bindsOf(p, "/tmp/s")).toBe(0);
  });

  it("U-4 없는 구역은 throw 없이 mount 도 없고, 뺀 plan 과 같다", () => {
    // A zone is a write root of its own; a missing pinned entry has nothing to remove, so it gets no mount.
    const zones = ["/tmp", "/tmp/nope"];
    const withMissing = plan(makeSandboxSpec({ writePaths: zones, denyUnlinkPaths: zones }), nested);
    const without = plan(makeSandboxSpec({ writePaths: zones, denyUnlinkPaths: ["/tmp"] }), nested);
    expect(withMissing.args).toEqual(without.args);
    expect(withMissing.args).not.toContain("/tmp/nope");
  });

  it("BP-1 쓰기 루트 바로 아래의 없는 고정 항목은 만들지도 mount 하지도 않고, 뺀 plan 과 같다 (T-1608)", () => {
    const S = `${H}/skills`;
    const withMissing = plan(makeSandboxSpec({ writePaths: [H], denyUnlinkPaths: [H, S] }));
    const without = plan(makeSandboxSpec({ writePaths: [H], denyUnlinkPaths: [H] }));
    expect(withMissing.create).toEqual([]);
    expect(withMissing.args).not.toContain(S);
    expect(withMissing.args).toEqual(without.args);
  });

  it("U-6 읽기 전용 부모 아래 구역은 규칙이 있어도 없어도 같은 plan 이고 --bind 는 1개", () => {
    const existing = { "/r": "dir", "/r/z": "dir" } as const;
    const a = plan(makeSandboxSpec({ writePaths: ["/r/z"], denyUnlinkPaths: ["/r/z"] }), existing);
    const b = plan(makeSandboxSpec({ writePaths: ["/r/z"], denyUnlinkPaths: [] }), existing);
    expect(a.args).toEqual(b.args);
    expect(bindsOf(a, "/r/z")).toBe(1);
  });

  it("UF-1 부모와 같은 상태의 있는 파일을 고정하라 하면 그 경로를 밝혀 throw 한다 (T-1742)", () => {
    const existing = { ...nested, "/tmp/pinned.txt": "file" } as const;
    expect(() =>
      buildBwrapPlan(
        makeSandboxSpec({ writePaths: ["/tmp"], denyUnlinkPaths: ["/tmp", "/tmp/pinned.txt"] }),
        envWith({ ...BASE, ...existing }),
      ),
    ).toThrow("/tmp/pinned.txt");
  });

  it("UF-2 같은 자리의 없는 항목은 throw 없이 건너뛰고, 뺀 plan 과 같다 (T-1742)", () => {
    const withMissing = plan(makeSandboxSpec({ writePaths: ["/tmp"], denyUnlinkPaths: ["/tmp", "/tmp/pinned.txt"] }), nested);
    const without = plan(makeSandboxSpec({ writePaths: ["/tmp"], denyUnlinkPaths: ["/tmp"] }), nested);
    expect(withMissing.args).toEqual(without.args);
  });

  it("UF-3 같은 자리의 있는 폴더는 throw 없이 자기 --bind 를 정확히 1개 낸다 (T-1742)", () => {
    const p = plan(makeSandboxSpec({ writePaths: ["/tmp"], denyUnlinkPaths: ["/tmp", "/tmp/other"] }), nested);
    expect(bindsOf(p, "/tmp/other")).toBe(1);
  });

  it("PM-07 U-7 승인돼 축에서 빠진 중첩 구역은 mount 를 갖지 않는다", () => {
    const p = plan(makeSandboxSpec({ writePaths: ["/tmp", "/tmp/s"], denyUnlinkPaths: ["/tmp"] }), nested);
    expect(bindsOf(p, "/tmp/s")).toBe(0);
  });
});

describe("T-1753 쓰기 가능한 핵심 경로 폴더는 자기 mount 로 고정된다 — denyUnlinkRoots", () => {
  const U = "/home/u";
  const DOCS = `${U}/Documents`;
  const ROOTS = ["/", U];
  const bindsOf = (p: BwrapPlan, target: string): number =>
    p.args.filter((a, i) => a === "--bind" && p.args[i + 1] === target && p.args[i + 2] === target).length;

  it("T-1753 CR-B1 승인 폴더(홈 직계)는 자기 --bind 를 갖는다 — 부모 홈은 읽기 전용", () => {
    const p = plan(makeSandboxSpec({ writePaths: [DOCS], denyUnlinkRoots: ROOTS }), { [DOCS]: "dir" });
    expect(bindsOf(p, DOCS)).toBe(1);
  });

  it("T-1753 CR-B2 부모와 상태가 같은 배치에서도 승인 폴더가 자기 --bind 를 갖는다 (축이 비면 지름길대로 0)", () => {
    const existing = { [DOCS]: "dir" } as const;
    const pinned = plan(makeSandboxSpec({ writePaths: [U, DOCS], denyUnlinkRoots: ROOTS }), existing);
    const shortcut = plan(makeSandboxSpec({ writePaths: [U, DOCS], denyUnlinkRoots: [] }), existing);
    expect(bindsOf(pinned, DOCS)).toBe(1);
    expect(bindsOf(shortcut, DOCS)).toBe(0);
  });

  it("T-1753 CR-B3 뿌리(홈)가 쓰기 뿌리면 있는 직계 폴더만 고정하고 파일은 고정하지 않는다 — throw 없음", () => {
    const existing = { [DOCS]: "dir", [`${U}/work`]: "dir", [`${U}/a.txt`]: "file" } as const;
    const p = plan(makeSandboxSpec({ writePaths: [U], denyUnlinkRoots: ROOTS }), existing);
    expect(bindsOf(p, DOCS)).toBe(1);
    expect(bindsOf(p, `${U}/work`)).toBe(1);
    expect(p.args).not.toContain(`${U}/a.txt`);
  });

  it("T-1753 CR-B4 계획 때 없는 직계 폴더는 고정되지 않는다 (mountsOnlyExisting 한계 — §3 D3)", () => {
    const p = plan(makeSandboxSpec({ writePaths: [U], denyUnlinkRoots: ROOTS }), { [DOCS]: "dir" });
    expect(p.args).not.toContain(`${U}/later`);
    expect(p.create).toEqual([]);
  });

  it("T-1753 CR-B5 읽기 전용인 핵심 폴더는 고정 mount 를 받지 않는다 — 축이 있어도 없어도 같은 계획", () => {
    const existing = { [DOCS]: "dir", "/opt": "dir" } as const;
    const withRoots = plan(makeSandboxSpec({ writePaths: [H], denyUnlinkRoots: ROOTS }), existing);
    const without = plan(makeSandboxSpec({ writePaths: [H] }), existing);
    expect(withRoots.args).toEqual(without.args);
  });
});

describe("T-2065 쓰기 금지 폴더를 품은 폴더는 자기 mount 로 고정된다", () => {
  const W = "/home/u/work";
  const APP = `${W}/app`;
  const GUIDE = `${APP}/docs`;
  const spec = (writePaths: string[]) => makeSandboxSpec({ writePaths, denyWritePaths: [GUIDE] });
  const bindsOf = (p: BwrapPlan, target: string): number =>
    p.args.filter((a, i) => a === "--bind" && p.args[i + 1] === target && p.args[i + 2] === target).length;

  it("PM-21 PM-22 C13 쓰기 뿌리와 쓰기 금지 폴더 사이의 폴더가 자기 --bind 를 하나 갖고, 쓰기 금지 폴더는 읽기 전용이다", () => {
    const p = plan(spec([W]), { [W]: "dir", [APP]: "dir", [GUIDE]: "dir" });
    expect(bindsOf(p, W)).toBe(1);
    expect(bindsOf(p, APP)).toBe(1);
    const at = (op: string, target: string) => p.args.findIndex((a, i) => a === op && p.args[i + 1] === target);
    expect(at("--ro-bind", GUIDE)).toBeGreaterThan(at("--bind", APP));
  });

  it("C12 쓰기 뿌리가 품지 않으면 고정이 없다", () => {
    const p = plan(spec(["/home/u/other"]), { "/home/u/other": "dir", [W]: "dir", [APP]: "dir", [GUIDE]: "dir" });
    expect(p.args).not.toContain(APP);
  });

  it("C13 상위가 없거나 파일이면 건너뛴다 — throw 없음", () => {
    expect(() => buildBwrapPlan(spec([W]), envWith({ ...BASE, [W]: "dir" }))).not.toThrow();
    expect(() => buildBwrapPlan(spec([W]), envWith({ ...BASE, [W]: "dir", [APP]: "file" }))).not.toThrow();
  });
});

// T-1559: the approval record left the home for the state folder, so the owner's `skills/` is no longer rebuilt
// around it. Was T-1187 D-1~D-4, D-6 (record carved out, `skills/` pinned and rebuilt; accepted in PM-02's third
// limit); the plans below are the resolver's shapes after the move.
describe("T-1559 skills/ 는 승인 기록 때문에 다시 지어지지 않는다 (명세 PM-02·PM-03)", () => {
  const S = `${H}/skills`;
  const LEGACY = `${S}/.approved.json`;
  /** The resolver's shape for the live owner: the home writable and pinned, nothing carved out in `skills/`. */
  const ownerSpec = () => makeSandboxSpec({ writePaths: [H], denyUnlinkPaths: [H] });
  /** A session that is not the live owner: the instruction layer (`skills/` whole) carved out. */
  const otherSpec = () =>
    makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/PROJECT.md`, S], denyUnlinkPaths: [H] });
  const tmpfsOn = (p: BwrapPlan, dir: string): boolean =>
    p.args.some((a, i) => a === "--tmpfs" && p.args[i + 1] === dir);

  it.each([
    ["기록이 없는 프로젝트", { [S]: "dir", [`${S}/a`]: "dir" }],
    ["옛 자리에 기록 파일이 남은 프로젝트", { [S]: "dir", [`${S}/a`]: "dir", [LEGACY]: "file" }],
  ] as const)("PM-02 SA-21 소유자 계획 — %s: skills/ 를 다시 짓지 않고 기록 파일 규칙도 없다", (_label, existing) => {
    const r = buildBwrapPlan(ownerSpec(), envWith({ ...BASE, [`${H}/PROJECT.md`]: "file", ...existing }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.rebuilt).not.toContain(S);
    expect(tmpfsOn(r.plan, S)).toBe(false);
    expect(r.plan.create).not.toContainEqual({ path: S, kind: "dir" });
    expect(access(r.plan, `${S}/new`).write).toBe(true);
    expect(access(r.plan, `${S}/a/SKILL.md`).write).toBe(true);
    expect(access(r.plan, LEGACY).write).toBe(true);
  });

  it("PM-02 SA-21 소유자 계획 — skills/ 가 없어도 셸 시작 전에 만들지 않는다(셸이 직접 만들 수 있다)", () => {
    const r = buildBwrapPlan(ownerSpec(), envWith({ ...BASE, [`${H}/PROJECT.md`]: "file" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.create).not.toContainEqual({ path: S, kind: "dir" });
    expect(access(r.plan, `${S}/new`).write).toBe(true);
  });

  describe("임시 구역의 코드 캐시 폴더 (T-2345)", () => {
    const Z = "/tmp";
    const CACHES = [`${Z}/tsx-1000`, `${Z}/node-compile-cache`];
    const zoneSpec = (writePaths: string[]) => makeSandboxSpec({ writePaths, denyWritePaths: CACHES });

    it("PM-23 CC-P1 두 폴더가 없으면 셸을 띄우기 전에 빈 폴더로 만들고 읽기 전용으로 마운트한다", () => {
      const p = plan(zoneSpec([H, Z]), { [Z]: "dir" });
      expect([...p.create].sort((a, b) => (a.path < b.path ? 1 : -1))).toEqual(CACHES.map((c) => ({ path: c, kind: "dir" })));
      for (const cache of CACHES) {
        expect(p.args.filter((arg, i) => arg === "--ro-bind" && p.args[i + 1] === cache)).toHaveLength(1);
        expect(access(p, `${cache}/x`)).toEqual({ read: true, write: false });
      }
      expect(access(p, `${Z}/other`).write).toBe(true);
      expect(p.rebuilt).not.toContain(Z);
      expect([...p.guarded].sort()).toEqual([...CACHES].sort());
    });

    it("PM-16 CC-P2 구역이 쓰기 루트가 아니면 만들지도 거부하지도 않는다", () => {
      const p = plan(zoneSpec([H]), { [Z]: "dir" });
      expect(p.create).toEqual([]);
      expect(p.guarded).toEqual([]);
      expect(access(p, `${CACHES[0]!}/x`).write).toBe(false);
    });

    it("PM-23 CC-P3 이름이 캐시가 아닌 없는 폴더는 지금처럼 거부된다", () => {
      const r = buildBwrapPlan(makeSandboxSpec({ writePaths: [Z], denyWritePaths: [`${Z}/tsx-abc`] }), envWith({ ...BASE, [Z]: "dir" }));
      expect(r).toEqual({ ok: false, error: { reason: "missing-protected-path", path: `${Z}/tsx-abc` } });
    });
  });

  it("D-5 회귀 — 다른 없는 보호 파일(지운 PROJECT.md)은 지금처럼 missing-protected-path 로 거부된다", () => {
    const r = buildBwrapPlan(
      makeSandboxSpec({ writePaths: [H], denyWritePaths: [`${H}/PROJECT.md`] }),
      envWith(BASE),
    );
    expect(r).toEqual({ ok: false, error: { reason: "missing-protected-path", path: `${H}/PROJECT.md` } });
  });

  it("PM-25 SA-22 지시 층째 막힌 세션 — skills/ 는 폴더째 읽기 전용이고, 없으면 빈 자리로 만든다(변경 전과 같다)", () => {
    const present = buildBwrapPlan(otherSpec(), envWith({ ...BASE, [`${H}/PROJECT.md`]: "file", [S]: "dir" }));
    expect(present.ok).toBe(true);
    if (!present.ok) return;
    expect(present.plan.rebuilt).not.toContain(S);
    expect(access(present.plan, `${S}/new`).write).toBe(false);
    expect(access(present.plan, `${S}/a/SKILL.md`).write).toBe(false);

    const missing = buildBwrapPlan(otherSpec(), envWith({ ...BASE, [`${H}/PROJECT.md`]: "file" }));
    expect(missing.ok).toBe(true);
    if (!missing.ok) return;
    expect(missing.plan.create).toContainEqual({ path: S, kind: "dir" });
    expect(access(missing.plan, `${S}/new`).write).toBe(false);
  });
});
