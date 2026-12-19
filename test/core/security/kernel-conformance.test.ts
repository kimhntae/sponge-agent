/**
 * 세 해석기 대조 (T-1232) — 같은 `SandboxSpec` 을 읽는 경로 판정(`path-boundary.ts`)·Seatbelt 프로필(`sandbox-profile.ts`)·
 * bubblewrap 계획(`bwrap-plan.ts`)이 **같은 뜻으로** 읽는지 본다. 축을 빠뜨리면 컴파일이 막지만(`assertAllAxesConsumed`)
 * 뜻이 같은지는 컴파일러가 못 본다 — 여기서 경로 표본마다 `{ read, write, unlink }` 를 세 쪽에서 구해 같음을 단언한다.
 *
 * 의도된 차이는 `EXPECTED_DIFFERENCES` 표에만 있다. 표에 없는 차이는 실패하고, 표의 규칙이 한 번도 쓰이지 않아도 실패한다
 * (낡은 면제가 남지 않게). 네트워크·mach·소켓 같은 비파일 규칙은 범위 밖이다.
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";
import { buildBwrapPlan, describeBwrapUnsupported, type BwrapEnv, type BwrapPlan, type DirEntry, type PathKind } from "../../../src/core/security/bwrap-plan.js";
import { decidePathAccess, isReadDenied } from "../../../src/core/security/path-boundary.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { effectiveAccess, isMountPoint } from "../../helpers/bwrap-effect.js";
import { sbplEffect } from "../../helpers/sbpl-effect.js";

const H = "/home/u";
const D = `${H}/.sponge`;
const P = `${D}/projects/p`;
const SH = `${D}/shared`;
const S = `${SH}/p`;

/** 파일로 있는 경로. 나머지 규칙·표본의 조상은 폴더다. */
const FILES = [
  `${P}/memory.md`,
  `${P}/todo.md`,
  `${P}/PROJECT.md`,
  `${P}/STRUCTURE.md`,
  `${P}/a.txt`,
  `${P}/notes/n.md`,
  `${P}/skills/a/SKILL.md`,
  `${P}/memory/logs/x`,
  `${SH}/USER.md`,
  `${S}/n.md`,
  `${D}/state/sessions.json`,
  `${D}/config/x`,
  `${D}/projects/q/f`,
  `${H}/.ssh/id`,
  `${H}/.aws/credentials`,
  `${H}/docs/x`,
  `${H}/out/y`,
  `${H}/.cargo/bin/tool`,
  `${H}/data/ref/r.csv`,
  "/tmp/t",
  "/tmp/s/f",
  "/etc/passwd",
];
const EXTRA_DIRS = [`${P}/memory`, `${P}/skills`, `${P}/notes`, `${P}/skills/extra`, "/tmp/s", "/etc"];

const files = new Set(FILES);
const dirs = new Set<string>(EXTRA_DIRS);
for (const f of FILES) for (let d = path.posix.dirname(f); d !== "/"; d = path.posix.dirname(d)) dirs.add(d);

/** 표본 파일시스템 — 모든 시나리오가 같은 트리를 본다(bwrap 이 폴더를 읽을 수 있어야 한다). */
function env(): BwrapEnv {
  const all = new Map<string, PathKind>([...dirs].map((d) => [d, "dir"]));
  for (const f of files) all.set(f, "file");
  return {
    arch: "x64",
    auxDir: "/tmp/sponge-bwrap-aux",
    pathKind: (p) => all.get(p) ?? "missing",
    listDir: (dir): DirEntry[] =>
      [...all.entries()]
        .filter(([p]) => path.posix.dirname(p) === dir)
        .map(([p, kind]) => ({ name: path.posix.basename(p), kind: kind === "dir" ? "dir" : "file" })),
  };
}

const personal = [`${P}/memory.md`, `${P}/todo.md`, `${P}/memory`];
const instruction = [`${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`];
const seals = [D, `${H}/.ssh`, `${H}/.aws`];
const pinned = [P, `${P}/skills`];

/** 세션 종류별 spec — resolver 없이 손으로 짓는다(순수 해석기만 본다). */
const SPECS: Record<string, SandboxSpec> = {
  owner: makeSandboxSpec({
    writePaths: [P, S, "/tmp"],
    denyWritePaths: [`${D}/config`, `${D}/state`, `${SH}/USER.md`],
    denyReadPaths: seals,
    allowReadPaths: [P, SH],
    denyOutboundPorts: [18789],
    denyUnlinkPaths: [...pinned, "/tmp"],
  }),
  scheduledNarrowed: makeSandboxSpec({
    writePaths: [P, S, "/tmp"],
    denyWritePaths: [...personal, ...instruction, `${D}/config`, `${D}/state`, `${SH}/USER.md`],
    denyReadPaths: [...seals, ...personal, `${SH}/USER.md`],
    allowReadPaths: [P, SH],
    denyOutboundPorts: [18789],
    denyOutboundNetwork: true,
    denyUnlinkPaths: [...pinned, "/tmp"],
    narrowRead: { denyRoots: [H], allowRoots: [`${H}/.cargo`, `${H}/data/ref`, "/tmp"] },
  }),
  writeRootInSeal: makeSandboxSpec({
    writePaths: [P, S],
    denyReadPaths: [D],
    allowReadPaths: [`${SH}`],
  }),
  writeRootInWriteException: makeSandboxSpec({
    writePaths: [P, `${P}/skills/extra`],
    denyWritePaths: [`${P}/skills`],
    denyReadPaths: [D],
    allowReadPaths: [P],
    denyUnlinkPaths: [P],
  }),
  pinnedFolders: makeSandboxSpec({
    writePaths: [P, `${H}/out`],
    denyReadPaths: [D, `${H}/.ssh`],
    allowReadPaths: [P],
    denyUnlinkPaths: [P, `${P}/skills`],
  }),
  tempZone: makeSandboxSpec({
    writePaths: [P, "/tmp", "/tmp/s"],
    denyReadPaths: [D],
    allowReadPaths: [P],
    denyUnlinkPaths: ["/tmp", "/tmp/s"],
  }),
};

/** 경로 표본 — 봉인 안팎, 쓰기 루트 안팎, 예외, 새 항목. */
const PROBES = [
  P, `${P}/a.txt`, `${P}/new.txt`, `${P}/notes/n.md`, `${P}/notes/new.md`, `${P}/memory.md`, `${P}/todo.md`,
  `${P}/memory/logs/x`, `${P}/PROJECT.md`, `${P}/STRUCTURE.md`, `${P}/skills`, `${P}/skills/a/SKILL.md`,
  `${P}/skills/extra`, `${P}/skills/extra/f`,
  D, `${D}/state/sessions.json`, `${D}/config/x`, `${D}/projects/q/f`, `${D}/projects`,
  SH, `${SH}/USER.md`, `${S}`, `${S}/n.md`, `${S}/new.md`, `${SH}/other/x`,
  `${H}/.ssh/id`, `${H}/.aws/credentials`, `${H}/docs/x`, `${H}/out`, `${H}/out/y`, `${H}/out/new`,
  `${H}/.cargo/bin/tool`, `${H}/data/ref/r.csv`,
  "/tmp", "/tmp/t", "/tmp/s", "/tmp/s/f", "/tmp/new", "/etc/passwd",
];

type Cell = { read: boolean; write: boolean; unlink: boolean };
type Reading = "boundary" | "seatbelt" | "bwrap";

function boundaryReading(spec: SandboxSpec, target: string): Cell {
  return {
    read: !isReadDenied(target, spec),
    write: decidePathAccess([{ path: target, mode: "write", content: "" }], spec).ok,
    // A file tool's removal is a write to the boundary; the pin is kernel-only (`denyUnlinkPaths` is ignored there).
    unlink: decidePathAccess([{ path: target, mode: "delete" }], spec).ok,
  };
}

function seatbeltReading(spec: SandboxSpec, target: string): Cell {
  const { read, write, unlink } = sbplEffect(buildSeatbeltProfile(spec), target);
  return { read, write, unlink };
}

function bwrapPlan(spec: SandboxSpec): BwrapPlan {
  const result = buildBwrapPlan(spec, env());
  if (!result.ok) throw new Error(`unexpected refusal: ${describeBwrapUnsupported(result.error)}`);
  return result.plan;
}

function bwrapReading(plan: BwrapPlan, target: string): Cell {
  const a = effectiveAccess(plan.args, target);
  return { ...a, unlink: a.write && !isMountPoint(plan.args, target) };
}

type Difference = { reading: Reading; axis: keyof Cell; target: string; got: boolean; seatbelt: boolean };
type Context = { spec: SandboxSpec; plan: BwrapPlan; cells: Record<Reading, Cell> };

/**
 * 의도된 차이. `explains` 가 참이면 그 차이는 이 규칙 탓이다. 쓰이지 않는 규칙은 낡은 것으로 보고 실패한다.
 * 기준 해석기는 Seatbelt 프로필(가장 많은 축을 읽는다)이고, 차이는 다른 쪽이 기준과 다른 칸이다.
 */
const EXPECTED_DIFFERENCES: { rule: string; reason: string; explains: (d: Difference, c: Context) => boolean }[] = [
  {
    rule: "bwrap-seal-over-write-root",
    reason:
      "마운트는 \"읽기 거부 ∩ 쓰기 허용\" 칸을 만들 수 없다 — 읽기를 숨기면 쓰기도 함께 사라진다. 봉인과 쓰기 루트가 겹치면 Linux 는 읽기·쓰기 모두 불가(더 엄격).",
    explains: (d, c) => d.reading === "bwrap" && !d.got && !c.cells.seatbelt.read && c.cells.seatbelt.write,
  },
  {
    rule: "bwrap-mount-refuses-unlink",
    reason:
      "자기 mount 인 폴더는 rmdir·rename 이 EBUSY/EROFS 로 막힌다 — 쓰기 루트는 묶음(pin) 여부와 상관없이 지우지 못한다(더 엄격). Seatbelt 는 pin 한 폴더만 막는다.",
    explains: (d) => d.reading === "bwrap" && d.axis === "unlink" && !d.got && d.seatbelt,
  },
  {
    rule: "boundary-ignores-kernel-only-axes",
    reason:
      "파일 도구 판정은 `narrowRead`·`denyUnlinkPaths` 를 읽지 않는다(좁힌 세션의 밖 경로는 도구 쪽에서 이미 거부, 묶음은 커널 전용) — 커널보다 느슨하다.",
    explains: (d, c) =>
      d.reading === "boundary" &&
      d.got &&
      !d.seatbelt &&
      ((d.axis === "read" && c.spec.narrowRead !== null) || d.axis === "unlink"),
  },
  {
    rule: "bwrap-missing-entry-unreadable",
    reason: "아직 없는 항목은 읽을 것이 없다 — 숨긴 폴더·다시 지은 폴더 안의 없는 경로는 마운트에 칸이 없어 읽기 ✗ 로 나온다. 있는 경로의 읽기는 이 규칙이 덮지 않는다.",
    explains: (d) => d.reading === "bwrap" && d.axis === "read" && !d.got && !files.has(d.target) && !dirs.has(d.target),
  },
  {
    rule: "bwrap-new-entry-in-rebuilt-folder",
    reason: "다시 지은 폴더(D12)는 새 항목을 받지 못한다 — 폴더 자신과 그 바로 아래의 없는 항목은 쓰기 ✗(더 엄격).",
    explains: (d, c) => d.reading === "bwrap" && d.axis !== "read" && !d.got && c.plan.rebuilt.some((dir) => path.posix.dirname(d.target) === dir || d.target === dir),
  },
];

describe("T-1232 세 해석기 대조 — path-boundary · Seatbelt 프로필 · bubblewrap 계획", () => {
  const used = new Set<string>();

  for (const [name, spec] of Object.entries(SPECS)) {
    it(`${name}: 표본 ${PROBES.length}개 × {read, write, unlink} 에서 표에 없는 차이가 없다`, () => {
      const plan = bwrapPlan(spec);
      const unexplained: Difference[] = [];
      for (const target of PROBES) {
        // 아직 없는 경로를 숨기는 규칙은 감시 목록으로 간다(D4③) — 마운트로는 판정할 수 없다.
        if (!files.has(target) && !dirs.has(target) && plan.watchMissing.some((w) => path.posix.dirname(target).startsWith(w))) continue;
        const cells: Record<Reading, Cell> = {
          boundary: boundaryReading(spec, target),
          seatbelt: seatbeltReading(spec, target),
          bwrap: bwrapReading(plan, target),
        };
        for (const reading of ["boundary", "bwrap"] as const) {
          for (const axis of ["read", "write", "unlink"] as const) {
            if (cells[reading][axis] === cells.seatbelt[axis]) continue;
            const d: Difference = { reading, axis, target, got: cells[reading][axis], seatbelt: cells.seatbelt[axis] };
            const rule = EXPECTED_DIFFERENCES.find((r) => r.explains(d, { spec, plan, cells }));
            if (rule === undefined) unexplained.push(d);
            else used.add(rule.rule);
          }
        }
      }
      expect(unexplained).toEqual([]);
    });
  }

  it("표의 모든 규칙이 어느 시나리오에선가 쓰인다(낡은 면제 금지)", () => {
    expect([...used].sort()).toEqual(EXPECTED_DIFFERENCES.map((r) => r.rule).sort());
  });
});
