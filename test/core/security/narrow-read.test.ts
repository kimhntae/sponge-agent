/**
 * 좁힌 읽기(`SandboxSpec.narrowRead`) — 순수 소비자들(Seatbelt 프로필·bwrap 계획·Claude Code settings·파일 도구 경계)과
 * 도구 루트 목록(run 20261109_t1162-cron-shell-network §5 D-·P-·B-·C-·PB-). 예약 실행 셸이 사용자 홈을 통째로 읽지 못하고,
 * 도구 설치 폴더·자기 일·승인된 읽기만 다시 연다. 봉인(PM-06)은 그 위에서 그대로 이긴다.
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";
import { buildBwrapPlan, describeBwrapUnsupported, type BwrapEnv, type BwrapPlan, type DirEntry, type PathKind } from "../../../src/core/security/bwrap-plan.js";
import { claudeSandboxSettings } from "../../../src/adapters/providers/claudecode/sandbox-claude-settings.js";
import { decidePathAccess, isWithin } from "../../../src/core/security/path-boundary.js";
import {
  TOOL_READ_RELATIVE_PATHS,
  buildDataDirReadHoles,
  buildDefaultDenyReadPaths,
  buildToolReadRoots,
  KEYCHAIN_MACH_SERVICES,
  perUserTempParent,
} from "../../../src/core/security/sandbox-defaults.js";
import { TRUST_CAPABILITIES } from "../../../src/core/security/trust-capabilities.js";
import { kernelReadRules, narrowReadAncestors, narrowReadHoles } from "../../../src/core/security/narrow-read.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { effectiveAccess } from "../../helpers/bwrap-effect.js";

const H = "/h";
const DATA = `${H}/.sponge`;
const PROJECT = `${DATA}/projects/daily`;
const OTHER = `${DATA}/projects/news`;
const USER_TEMP = "/private/var/folders/ab/cd";
const T = `${USER_TEMP}/T`;
const REF = `${H}/data/ref`;

/** 예약 실행(deferred-owner)이 받는 꼴의 스펙 — resolver 없이 손으로 짓는다(순수 소비자만 본다). */
function cronSpec(overrides: { allowRoots?: readonly string[] } = {}): SandboxSpec {
  return {
    writePaths: [PROJECT, `${DATA}/shared/daily`, "/private/tmp", T],
    denyWritePaths: [`${PROJECT}/PROJECT.md`, `${PROJECT}/skills`],
    denyReadPaths: [...buildDefaultDenyReadPaths({ homeDir: H, spongeDataDir: DATA }), `${PROJECT}/memory.md`],
    allowReadPaths: buildDataDirReadHoles({ spongeDataDir: DATA, currentProjectDir: PROJECT, sharedZoneReadable: true }),
    denyOutboundPorts: [4317],
    denyOutboundNetwork: true,
    denyUnlinkPaths: ["/private/tmp", T], denyUnlinkRoots: [],
    broadWrite: null,
    narrowRead: {
      denyRoots: [H, USER_TEMP],
      allowRoots: overrides.allowRoots ?? [...buildToolReadRoots(H), REF, "/private/tmp", T],
    },
  };
}

const ownerSpec = (): SandboxSpec => ({ ...cronSpec(), denyOutboundNetwork: false, narrowRead: null });

/** 홈 상대 금지 루트 — 도구 루트가 이것과 같거나 그 조상이면 안 된다(A2). */
const FORBIDDEN = [
  ".ssh", ".aws", ".gnupg", ".config", "Library", "Library/Application Support", "Library/Cookies",
  "Library/Keychains", "Documents", "Desktop", "Downloads", ".zshrc", ".bash_profile", ".claude",
];

describe("도구 설치 폴더 목록 (D-)", () => {
  it("NR-D1 홈 상대 경로 17개이고 절대경로·`..`·빈 문자열이 없다", () => {
    expect([...TOOL_READ_RELATIVE_PATHS].sort()).toEqual(
      [
        ".nvm", "Library/pnpm", ".cache/node/corepack", ".gitconfig", ".config/git", ".pyenv", ".rbenv", ".cargo",
        ".rustup", ".volta", ".fnm", ".bun", ".deno", ".asdf", ".local/bin", ".local/share/uv", "Library/Python",
      ].sort(),
    );
    for (const p of TOOL_READ_RELATIVE_PATHS) {
      expect(p, p).not.toBe("");
      expect(path.isAbsolute(p), p).toBe(false);
      expect(p.split("/"), p).not.toContain("..");
    }
    expect(buildToolReadRoots(H)).toEqual(TOOL_READ_RELATIVE_PATHS.map((p) => `${H}/${p}`));
  });

  it("PM-06 NR-D2 도구 루트가 품은 비밀은 더 깊은 봉인으로 따로 있다 — .cargo/credentials*", () => {
    const seals = buildDefaultDenyReadPaths({ homeDir: H, spongeDataDir: DATA });
    expect(seals).toEqual(expect.arrayContaining([`${H}/.cargo/credentials`, `${H}/.cargo/credentials.toml`]));
    for (const root of buildToolReadRoots(H)) {
      // 도구 루트 자신이 봉인 안이면 안 된다(봉인이 이기지만 목록이 틀린 것이다).
      expect(seals.some((seal) => isWithin(root, seal)), root).toBe(false);
      // 도구 루트가 봉인을 품으면 그 봉인은 루트보다 깊다 — 깊은 쪽이 이긴다.
      for (const seal of seals.filter((s) => isWithin(s, root))) expect(seal.length, seal).toBeGreaterThan(root.length);
    }
  });

  it("NR-D3 도구 루트 가운데 금지 루트와 같거나 그 조상인 것이 없다", () => {
    for (const root of TOOL_READ_RELATIVE_PATHS) {
      for (const forbidden of FORBIDDEN) {
        expect(isWithin(`${H}/${forbidden}`, `${H}/${root}`), `${root} ⊇ ${forbidden}`).toBe(false);
      }
      expect(root).not.toBe(".");
    }
  });
});

describe("신뢰 능력표 (T-)", () => {
  it("PM-25 NR-T1 userDataRead: 소유자 full · 예약 실행·제3자 narrow, 예약 실행 셸 네트워크 열은 켜짐(백엔드 조건은 trust-capabilities 테스트)", () => {
    expect(TRUST_CAPABILITIES["live-owner"].userDataRead).toBe("full");
    expect(TRUST_CAPABILITIES["deferred-owner"].userDataRead).toBe("narrow");
    expect(TRUST_CAPABILITIES["third-party"].userDataRead).toBe("narrow");
    expect(TRUST_CAPABILITIES["deferred-owner"].shellNetwork).toBe(true);
  });
});

describe("사용자별 임시 부모 (Z-)", () => {
  it("PM-23 NR-Z1 macOS $TMPDIR 꼴이면 부모를, 끝 `/` 없이 돌려준다", () => {
    expect(perUserTempParent("/private/var/folders/ab/cd/T/")).toBe(USER_TEMP);
    expect(perUserTempParent("/private/var/folders/ab/cd/T")).toBe(USER_TEMP);
    expect(perUserTempParent("/var/folders/ab/cd/T")).toBe("/var/folders/ab/cd");
  });

  it("PM-23 NR-Z2·Z3 $TMPDIR 이 없거나 /tmp 이거나 /var/folders 밖이면 없다", () => {
    for (const tmpdir of [undefined, "/tmp", "/private/tmp", `${H}/tmp`, "/var/folders/ab/T", "/private/var/folders/ab/cd/X"]) {
      expect(perUserTempParent(tmpdir), String(tmpdir)).toBeUndefined();
    }
  });
});

describe("Seatbelt 프로필 (P-)", () => {
  // 2026-11-09 T-1167: 이전 기대값은 "키체인 줄도 없다" — 키체인 거부는 좁힘 축이 아니라 모든 프로필의 줄이 됐다.
  it("NR-P1 KC-U4 narrowRead 가 null 이면 좁힘·조상 stat 줄은 없고, 키체인 줄은 있다", () => {
    const profile = buildSeatbeltProfile(ownerSpec());
    expect(profile).not.toContain("; read: narrowed");
    expect(profile).not.toContain("; read: stat of the folders above a reopened path");
    for (const name of KEYCHAIN_MACH_SERVICES) expect(profile).toContain(`(global-name "${name}")`);
  });

  it("NR-P2 좁힘 거부 → 구멍 허용 → 기존 읽기 블록 순서로 나온다", () => {
    const profile = buildSeatbeltProfile(cronSpec());
    const narrowDeny = profile.indexOf(`(deny file-read* (subpath "${H}"))`);
    const hole = profile.indexOf(`(allow file-read* (subpath "${H}/.nvm"))`);
    const readBlock = profile.indexOf("; read: deny-list");
    const seal = profile.indexOf(`(deny file-read* (subpath "${H}/.ssh"))`);
    for (const at of [narrowDeny, hole, readBlock, seal]) expect(at).toBeGreaterThan(-1);
    expect(narrowDeny).toBeLessThan(hole);
    expect(hole).toBeLessThan(readBlock);
    expect(readBlock).toBeLessThan(seal);
    expect(profile).toContain(`(deny file-read* (subpath "${USER_TEMP}"))`);
    expect(profile).toContain(`(allow file-read* (subpath "${T}"))`);
  });

  it("PM-06 NR-P3 도구 루트 안의 봉인(.cargo/credentials.toml)이 구멍(.cargo)보다 뒤에 있어 이긴다", () => {
    const profile = buildSeatbeltProfile(cronSpec());
    const hole = profile.indexOf(`(allow file-read* (subpath "${H}/.cargo"))`);
    const seal = profile.indexOf(`(deny file-read* (subpath "${H}/.cargo/credentials.toml"))`);
    expect(hole).toBeGreaterThan(-1);
    expect(seal).toBeGreaterThan(hole);
  });

  it("PM-06 NR-P4 조상 stat 은 literal 이고 봉인 안이 없다 — 홈 전체 stat 은 내지 않는다", () => {
    const spec = cronSpec({ allowRoots: [`${H}/.cache/node/corepack`, `${H}/Library/pnpm`] });
    const ancestors = narrowReadAncestors(spec);
    expect(ancestors).toEqual(expect.arrayContaining([H, `${H}/.cache`, `${H}/.cache/node`, `${H}/Library`]));
    for (const p of ancestors) {
      expect(spec.denyReadPaths.some((seal) => isWithin(p, seal)), p).toBe(false);
    }
    const profile = buildSeatbeltProfile(spec);
    expect(profile).not.toMatch(/\(allow file-read-metadata \(subpath/);
    const metadataLines = profile.split("\n").filter((line) => line.startsWith("(allow file-read-metadata"));
    const literals = metadataLines.flatMap((line) => [...line.matchAll(/\(literal "([^"]+)"\)/g)].map((m) => m[1]!));
    const insideSeal = literals.filter((p) => spec.denyReadPaths.some((seal) => isWithin(p, seal)));
    // 예외는 6a 의 줄 — 쓰기 루트(집)까지 가는 봉인 폴더인 데이터 폴더와 projects/ 뿐이다 (T-1168).
    expect(insideSeal).toEqual([DATA, `${DATA}/projects`]);
  });

  // 2026-11-09 T-1167: 이전 기대값은 "예약 실행에만"(소유자 프로필엔 mach-lookup 없음) — 소유자 셸도 막는다(PM-06).
  it("PM-06 NR-P5 키체인 데몬 mach-lookup 거부 — 예약 실행·소유자 모두", () => {
    for (const profile of [buildSeatbeltProfile(cronSpec()), buildSeatbeltProfile(ownerSpec())]) {
      expect(profile).toMatch(/\(deny mach-lookup \(global-name "com\.apple\.SecurityServer"\) \(global-name "com\.apple\.securityd"\)\)/);
    }
  });

  it("PM-25 NR-P6 좁힘이 켜져도 셸 네트워크 거부가 그대로다", () => {
    const profile = buildSeatbeltProfile(cronSpec());
    expect(profile).toContain("(deny network-outbound (remote ip))");
    expect(profile).toContain(`(deny mach-lookup (global-name "com.apple.dnssd.service"))`);
  });
});

describe("백엔드 간 같은 답", () => {
  it("NR-P7 좁힌 루트보다 넓은 구멍(홈을 품는 읽기 승인)은 홈을 다시 열지 않는다 — Seatbelt·bwrap 이 같다", () => {
    const wide = "/";
    const spec = cronSpec({ allowRoots: [...buildToolReadRoots(H), wide] });
    const profile = buildSeatbeltProfile(spec);
    // 깊이 순서: 넓은 허용이 먼저, 좁힌 루트 거부가 뒤 — 뒤가 이긴다.
    expect(profile.indexOf(`(allow file-read* (subpath "/"))`)).toBeLessThan(profile.indexOf(`(deny file-read* (subpath "${H}"))`));
    expect(effectiveAccess(plan(spec).args, `${H}/Documents`).read).toBe(false);
  });
});

/** 가짜 파일시스템 — 키가 있는 경로만 존재한다(bwrap-plan.test.ts 와 같은 꼴). */
function envWith(existing: Record<string, "file" | "dir">): BwrapEnv {
  return {
    arch: "x64",
    auxDir: "/tmp/sponge-bwrap-aux",
    pathKind: (p: string): PathKind => existing[p] ?? "missing",
    listDir: (dir: string): DirEntry[] =>
      Object.entries(existing)
        .filter(([p]) => p !== dir && p.slice(0, p.lastIndexOf("/")) === dir)
        .map(([p, kind]) => ({ name: p.slice(p.lastIndexOf("/") + 1), kind })),
  };
}

const FS: Record<string, "file" | "dir"> = {
  [H]: "dir",
  [`${H}/.nvm`]: "dir",
  [`${H}/.cargo`]: "dir",
  [`${H}/.cargo/credentials.toml`]: "file",
  [`${H}/.gitconfig`]: "file",
  [`${H}/.zshrc`]: "file",
  [`${H}/.ssh`]: "dir",
  [`${H}/.ssh/id_test`]: "file",
  [`${H}/Documents`]: "dir",
  [`${H}/data`]: "dir",
  [REF]: "dir",
  [DATA]: "dir",
  [`${DATA}/projects`]: "dir",
  [PROJECT]: "dir",
  [`${PROJECT}/PROJECT.md`]: "file",
  [`${PROJECT}/skills`]: "dir",
  [`${PROJECT}/memory.md`]: "file",
  [OTHER]: "dir",
  [`${DATA}/shared`]: "dir",
  [`${DATA}/shared/skills`]: "dir",
  ["/private"]: "dir",
  ["/private/tmp"]: "dir",
  [USER_TEMP]: "dir",
  [T]: "dir",
  [`${USER_TEMP}/C`]: "dir",
};

function plan(spec: SandboxSpec, existing: Record<string, "file" | "dir"> = FS): BwrapPlan {
  const result = buildBwrapPlan(spec, envWith(existing));
  if (!result.ok) throw new Error(`unexpected refusal: ${describeBwrapUnsupported(result.error)}`);
  return result.plan;
}

describe("bwrap 계획 (B-)", () => {
  it("PM-06 NR-B1 홈은 숨기고 구멍은 다시 열고, 구멍 안 봉인은 숨긴 그대로다", () => {
    const p = plan(cronSpec());
    const read = (target: string): boolean => effectiveAccess(p.args, target).read;
    expect(read(`${H}/Documents`)).toBe(false);
    expect(read(`${H}/.zshrc`)).toBe(false);
    expect(read(`${H}/.nvm`)).toBe(true);
    expect(read(`${H}/.cargo`)).toBe(true);
    expect(read(`${H}/.cargo/credentials.toml`)).toBe(false);
    expect(read(`${H}/.ssh/id_test`)).toBe(false);
    expect(read(REF)).toBe(true);
    expect(read(PROJECT)).toBe(true);
    expect(read(OTHER)).toBe(false);
    expect(read(T)).toBe(true);
    expect(read(`${USER_TEMP}/C`)).toBe(false);
  });

  it("NR-B2 narrowRead 가 null 이면 계획이 축이 없던 때와 같다", () => {
    const owner = ownerSpec();
    expect(plan(owner)).toEqual(plan({ ...owner, ...kernelReadRules(owner) }));
    expect(kernelReadRules(owner)).toEqual({ denyReadPaths: owner.denyReadPaths, allowReadPaths: owner.allowReadPaths });
  });

  it("NR-B3 숨긴 홈 안의 파일 구멍(.gitconfig)은 그 파일만 바인드하고, 홈은 rebuilt 가 아니다", () => {
    const p = plan(cronSpec());
    expect(effectiveAccess(p.args, `${H}/.gitconfig`).read).toBe(true);
    const binds = p.args.flatMap((a, i) => (a === "--ro-bind" || a === "--bind" ? [p.args[i + 2]!] : []));
    expect(binds).toContain(`${H}/.gitconfig`);
    expect(binds).not.toContain(H);
    expect(p.rebuilt).not.toContain(H);
    // 홈 맨 위에 항목이 더 있어도 재시작 판정 입력이 같다.
    const more = plan(cronSpec(), { ...FS, [`${H}/new-file`]: "file", [`${H}/new-dir`]: "dir" });
    expect(more.rebuilt).toEqual(p.rebuilt);
    expect(more.unbound).toEqual(p.unbound);
    expect(more.watchMissing).toEqual(p.watchMissing);
  });

  it("PM-06 NR-B4 봉인 안을 가리키는 허용 루트가 와도 봉인 안 바인드가 없다", () => {
    // resolver 는 봉인 안 허용 루트를 빼지만(R-4), 소비자도 봉인을 이기게 두지 않는지 본다.
    const spec = cronSpec({ allowRoots: [...buildToolReadRoots(H), REF] });
    const p = plan(spec);
    const binds = p.args.flatMap((a, i) => (a === "--ro-bind" || a === "--bind" ? [p.args[i + 2]!] : []));
    expect(binds.filter((b) => isWithin(b, `${H}/.ssh`) || isWithin(b, OTHER))).toEqual([]);
  });
});

describe("Claude Code settings (C-)", () => {
  it("NR-C1 예약 실행은 denyRead 에 좁힘 루트, allowRead 에 구멍 — null 이면 지금과 같다", () => {
    const cron = claudeSandboxSettings(cronSpec(), true).sandbox["filesystem"] as { denyRead: string[]; allowRead: string[] };
    expect(cron.denyRead).toEqual(expect.arrayContaining([H, USER_TEMP, `${H}/.ssh`]));
    expect(cron.allowRead).toEqual(expect.arrayContaining([`${H}/.nvm`, `${H}/.gitconfig`, REF, T, PROJECT]));
    const owner = ownerSpec();
    const ownerFs = claudeSandboxSettings(owner, true).sandbox["filesystem"] as { denyRead: string[]; allowRead: string[] };
    expect(ownerFs.denyRead).toEqual([...owner.denyReadPaths]);
    expect(ownerFs.allowRead).toEqual([...owner.allowReadPaths]);
    // 권한 규칙은 봉인에만 — 좁힘 루트(홈)는 거부 규칙이 되지 않는다.
    const rules = claudeSandboxSettings(cronSpec(), true).permissions.deny;
    expect(rules).not.toContain(`Read(/${H})`);
    expect(rules).toEqual(claudeSandboxSettings(owner, true).permissions.deny);
  });
});

describe("파일 도구 경계 (PB-)", () => {
  it("NR-PB1 narrowRead 는 파일 도구 판정에 영향이 없다", () => {
    for (const target of [`${H}/.nvm/x`, `${H}/Documents/x`, `${H}/.ssh/id_test`, `${PROJECT}/a.md`]) {
      const access = [{ path: target, mode: "read" as const }];
      expect(decidePathAccess(access, cronSpec()), target).toEqual(decidePathAccess(access, { ...cronSpec(), narrowRead: null }));
    }
  });
});

describe("구멍 도출", () => {
  it("NR-H1 좁힌 루트 안의 쓰기 루트는 구멍이 된다 — 셸이 나중에 더한 임시 폴더도", () => {
    const spec = { ...cronSpec({ allowRoots: [] }), writePaths: [PROJECT, `${H}/scratch`] };
    expect(narrowReadHoles(spec)).toEqual([PROJECT, `${H}/scratch`]);
    expect(narrowReadHoles({ ...spec, narrowRead: null })).toEqual([]);
  });
});
