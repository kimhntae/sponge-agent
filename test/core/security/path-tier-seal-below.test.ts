/**
 * `hasSealBelow` — 걷는 쪽이 파일 판정을 생략해도 되는지 (T-2059 D5, A1~A3).
 *
 * `false` 는 "이 폴더의 파일은 폴더와 답이 같다"는 약속이다. 이 약속이 전체 판정(`decidePathTier`)과 갈리면 봉인 파일이 샌다.
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decidePathTier, hasSealBelow } from "../../../src/core/security/path-tier.js";
import { resolvePathBoundary } from "../../../src/app/security/sandbox-resolver.js";
import type { PathBoundary } from "../../../src/contracts/security/path-tier.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { testPathBoundary } from "../../helpers/path-boundary.js";

// 실재하지 않는 루트 — 실제 파일시스템의 링크에 흔들리지 않는다.
const HOME = "/nonexist-home/u";
const DATA = `${HOME}/.sponge`;

const isHard = (target: string, boundary: PathBoundary): boolean =>
  decidePathTier({ path: target, mode: "read" }, boundary.spec, boundary.grants).tier === "hard";

/** 폴더는 열려 있고 생략해도 된다는데 바로 아래 파일은 봉인인 쌍 — 하나라도 있으면 샌다. */
const diverging = (pairs: readonly (readonly [string, string])[], boundary: PathBoundary): string[] =>
  pairs
    .filter(([folder, file]) => !isHard(folder, boundary) && !hasSealBelow(folder, boundary.spec) && isHard(file, boundary))
    .map(([, file]) => file);

function boundaryFor(trust: InputTrust, bypassOn: boolean): PathBoundary {
  const options = makeSandboxOptions(HOME);
  return resolvePathBoundary({
    sessionKey: "project:main:cli",
    trust,
    bypassOn,
    config: { denyRead: [`${HOME}/Documents/secret.txt`, `${HOME}/work/blocked`] },
    projects: { ...options.projects, projectDir: (name) => `${DATA}/projects/${name}` },
    homeDir: HOME,
    spongeDataDir: DATA,
    gatewayPort: null,
    mcpPort: null,
    guideDir: null,
    bundledSkillsDir: null,
  });
}

const FOLDERS = [
  "/",
  "/nonexist-home",
  HOME,
  `${HOME}/.config`,
  `${HOME}/.cargo`,
  `${HOME}/.ssh`,
  `${HOME}/Documents`,
  `${HOME}/Documents/deep`,
  `${HOME}/work`,
  `${HOME}/work/blocked`,
  `${HOME}/Library`,
  DATA,
  `${DATA}/config`,
  `${DATA}/state`,
  `${DATA}/projects`,
  `${DATA}/projects/main`,
  `${DATA}/projects/main/memory`,
  `${DATA}/projects/main/notes`,
  `${DATA}/projects/beta`,
  `${DATA}/shared`,
  `${DATA}/shared/beta`,
  `${DATA}/shared/skills`,
];
const FILES = ["plan.md", "memory.md", "todo.md", "USER.md", "secret.txt", ".netrc", "credentials", "credentials.toml", "gh", "config.yaml"];
const PAIRS = FOLDERS.flatMap((folder) => FILES.map((file) => [folder, path.join(folder, file)] as const));

describe("hasSealBelow (T-2059)", () => {
  it("A1 봉인을 품은 폴더만 true 이고, 이름만 앞이 같은 폴더는 아니다", () => {
    const { spec } = testPathBoundary("/h/project", { deny: ["/h/.ssh"] });
    expect(hasSealBelow("/h", spec)).toBe(true);
    expect(hasSealBelow("/", spec)).toBe(true);
    expect(hasSealBelow("/h/project", spec)).toBe(false);
    expect(hasSealBelow("/h/.sshx", spec)).toBe(false);
  });

  it.each([
    ["소유자", "live-owner", false],
    ["예약 실행", "deferred-owner", false],
    ["제3자", "third-party", false],
    ["bypass", "live-owner", true],
  ] as const)("PM-06 A2 %s 경계에서 생략한 파일의 답은 전체 판정과 같다", (_label, trust, bypassOn) => {
    const boundary = boundaryFor(trust, bypassOn);
    expect(diverging(PAIRS, boundary)).toEqual([]);
    const open = FOLDERS.filter((folder) => !isHard(folder, boundary));
    expect(open.some((folder) => hasSealBelow(folder, boundary.spec))).toBe(true);
    expect(open.some((folder) => !hasSealBelow(folder, boundary.spec))).toBe(true);
  });

  it("PM-06 A3 Gateway 프로세스 경로도 거부 목록에 없지만 생략되지 않는다", () => {
    const boundary = testPathBoundary("/h/project");
    const pairs = [
      ["/", "/proc"],
      ["/dev", "/dev/stderr"],
      ["/dev", "/dev/stdout"],
      ["/dev/fd", "/dev/fd/1"],
      ["/proc/self", "/proc/self/environ"],
      ["/proc/123", "/proc/123/environ"],
    ] as const;
    for (const [, file] of pairs) expect(isHard(file, boundary)).toBe(true);
    expect(diverging(pairs, boundary)).toEqual([]);
  });
});
