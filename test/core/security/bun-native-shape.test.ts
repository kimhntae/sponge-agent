/**
 * 임시 구역의 bun 네이티브 모듈 — 이름의 모양으로 쓰기를 거부하는 판정 (T-2373, 명세 PM-23 의 예외).
 * 파일 도구의 판정과 macOS 프로필이 같은 경로에 같은 답을 내는지 본다. IO 없음. 실커널은 `temp-code-cache-kernel.test.ts` K-10~K-13.
 */
import { describe, expect, it } from "vitest";
import type { PathAccess } from "../../../src/contracts/security/path-access.js";
import type { PathGrantView } from "../../../src/contracts/security/path-tier.js";
import type { SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { decidePathAccess } from "../../../src/core/security/path-boundary.js";
import { decidePathTier, isWriteRootAllowed } from "../../../src/core/security/path-tier.js";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";
import { tempBunModuleZones, tempCodeCacheNames } from "../../../src/core/security/temp-code-caches.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { sbplEffect } from "../../helpers/sbpl-effect.js";

const PROJECT = "/work/project";
const ZONES = ["/zone", "/other/tmp"] as const;
const cachesOf = (zones: readonly string[]): string[] => zones.flatMap((zone) => tempCodeCacheNames(501).map((name) => `${zone}/${name}`));

const REFUSED = [
  ".bun-501-abc123.node", ".bun-0-a.node", ".bun-501-a-b.node", ".bun-501-XYZ_9.node", ".BUN-501-ABC.NODE", ".bun-501-abc.node/x",
].flatMap((name) => ZONES.map((zone) => `${zone}/${name}`));
const OTHER_NAMES = [
  ".bun-501-.node", ".bun--abc.node", ".bun-abc-x.node", "bun-501-a.node", "x.bun-501-a.node", ".bun-501-a.node.bak", ".bun-501-a.nodes", ".bun-501-aXnode",
].flatMap((name) => ZONES.map((zone) => `${zone}/${name}`));
const OTHER_PLACES = [...ZONES.flatMap((zone) => [`${zone}/sub/.bun-501-a.node`, `${zone}2/.bun-501-a.node`]), `${PROJECT}/.bun-501-a.node`];
const LEFT_ALONE = [...OTHER_NAMES, ...OTHER_PLACES];
const HELD = REFUSED[0]!;

/** 경로 하나에 대한 접근 — 쓰기에는 계약이 요구하는 내용을 채운다. */
const accessTo = (target: string, mode: PathAccess["mode"]): PathAccess =>
  mode === "write" ? { path: target, mode, content: "" } : { path: target, mode };

const BYPASS = { denyWrite: [], denyWriteSegments: [] };
const specOf = (overrides: Partial<SandboxSpec> = {}): SandboxSpec =>
  makeSandboxSpec({ writePaths: [PROJECT, ...ZONES], denyWritePaths: cachesOf(ZONES), ...overrides });
/** 캐시 이름이 없는 같은 명세 — 모양 규칙이 없을 때의 답이다. */
const without = (spec: SandboxSpec): SandboxSpec => ({ ...spec, denyWritePaths: [] });
const view: PathGrantView = {
  home: PROJECT,
  ownSharedDir: null,
  sharedZone: { dir: "/data/shared", userSkillsDir: "/data/shared/skills" },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: ZONES,
};
const bypassView: PathGrantView = { ...view, bypass: { persistenceRoots: [], folded: { roots: [], segments: false } } };

describe("bun 네이티브 모듈의 모양 — 파일 도구의 판정 (T-2373)", () => {
  it("PM-23 S-1 S-5 구역 바로 아래의 모양과 그 아래는 세 판정이 모두 쓰기·삭제를 거부한다", () => {
    const spec = specOf();
    for (const target of REFUSED) {
      for (const mode of ["write", "delete"] as const) {
        expect(decidePathAccess([accessTo(target, mode)], spec), target).toEqual({ ok: false, rule: "write-carved-out" });
        expect(decidePathTier({ path: target, mode }, spec, view), target).toEqual({ tier: "hard", rule: "write-carved-out" });
      }
      expect(isWriteRootAllowed(target, spec), target).toBe(false);
    }
  });

  it("PM-23 S-2 S-3 S-5 옆 이름과 옆 자리는 캐시 이름이 없는 명세와 같은 답이다", () => {
    const spec = specOf();
    for (const target of LEFT_ALONE) {
      for (const mode of ["write", "delete"] as const) {
        expect(decidePathAccess([accessTo(target, mode)], spec), target).toEqual(decidePathAccess([accessTo(target, mode)], without(spec)));
        expect(decidePathTier({ path: target, mode }, spec, view), target).toEqual(decidePathTier({ path: target, mode }, without(spec), view));
      }
      expect(isWriteRootAllowed(target, spec), target).toBe(true);
    }
    for (const target of OTHER_NAMES) expect(decidePathAccess([accessTo(target, "write")], spec), target).toEqual({ ok: true });
  });

  it("PM-23 S-4 구역은 코드 캐시 이름이 든 거부 경로의 부모이고, 그런 항목이 없으면 모양을 막지 않는다", () => {
    expect(tempBunModuleZones(cachesOf(ZONES))).toEqual([...ZONES]);
    for (const denyWritePaths of [[], [`${PROJECT}/skills`, "/data/config"]]) {
      expect(tempBunModuleZones(denyWritePaths)).toEqual([]);
      for (const target of REFUSED) {
        expect(decidePathAccess([accessTo(target, "write")], specOf({ denyWritePaths })), target).toEqual({ ok: true });
      }
    }
  });

  it("PM-23 S-5 읽기는 그대로다", () => {
    const spec = specOf();
    for (const target of [...REFUSED, ...LEFT_ALONE]) {
      expect(decidePathAccess([accessTo(target, "read")], spec), target).toEqual({ ok: true });
      expect(decidePathTier({ path: target, mode: "read" }, spec, view), target).toEqual(decidePathTier({ path: target, mode: "read" }, without(spec), view));
    }
  });

  it("PM-14 S-6 그 파일이나 구역의 승인과 bypass 도 열지 못한다", () => {
    for (const [spec, grants] of [
      [specOf({ writePaths: [PROJECT, HELD] }), view],
      [specOf({ writePaths: [PROJECT, ...ZONES] }), { ...view, tempZones: [] }],
      [specOf({ broadWrite: BYPASS }), bypassView],
      [specOf({ writePaths: [PROJECT], broadWrite: BYPASS }), { ...bypassView, tempZones: [] }],
    ] as const) {
      expect(decidePathTier({ path: HELD, mode: "write" }, spec, grants)).toEqual({ tier: "hard", rule: "write-carved-out" });
    }
  });
});

describe("bun 네이티브 모듈의 모양 — macOS 프로필 (T-2373)", () => {
  for (const [name, spec] of [
    ["구역이 쓰기 루트", specOf()],
    ["그 파일 자체가 쓰기 루트", specOf({ writePaths: [PROJECT, ...REFUSED] })],
    ["bypass", specOf({ broadWrite: BYPASS })],
  ] as const) {
    it(`PM-23 P-1 ${name} — 모양은 쓰기·삭제가 막히고 읽히며, 나머지는 캐시 이름이 없을 때와 같다`, () => {
      const profile = buildSeatbeltProfile(spec);
      const plain = buildSeatbeltProfile(without(spec));
      for (const target of REFUSED) expect(sbplEffect(profile, target), target).toMatchObject({ write: false, unlink: false, read: true });
      for (const target of LEFT_ALONE) expect(sbplEffect(profile, target), target).toEqual(sbplEffect(plain, target));
    });
  }

  it("PM-23 P-2 구역 이름의 특수 글자는 글자 그대로 읽는다", () => {
    const zone = "/z.a+(b)[c]";
    const lookalike = "/zXa+(b)[c]";
    const profile = buildSeatbeltProfile(specOf({ writePaths: [zone, lookalike], denyWritePaths: cachesOf([zone]) }));
    expect(sbplEffect(profile, `${zone}/.bun-501-a.node`).write).toBe(false);
    expect(sbplEffect(profile, `${lookalike}/.bun-501-a.node`).write).toBe(true);
  });

  it("PM-23 P-3 프로필의 쓰기 답이 파일 도구의 답과 같다", () => {
    const spec = specOf();
    const profile = buildSeatbeltProfile(spec);
    const differing = [...REFUSED, ...LEFT_ALONE].filter(
      (target) => sbplEffect(profile, target).write !== decidePathAccess([accessTo(target, "write")], spec).ok,
    );
    expect(differing).toEqual([]);
  });

  it("PM-23 P-4 캐시 이름이 없는 세션의 프로필에는 그 줄이 없다", () => {
    for (const denyWritePaths of [[], ["/proj/skills"]]) {
      expect(buildSeatbeltProfile(specOf({ denyWritePaths }))).not.toMatch(/bun|\[bB\]/i);
    }
  });
});
