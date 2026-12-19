/**
 * 검색 도구(`glob`·`grep`)에 넘기는 세션 경계 대역 (T-2059).
 *
 * 기본값은 **봉인이 하나도 없는** 경계다 — 봉인이 아닌 것(패턴·한도·개인층 제외)을 보는 테스트가 쓴다. 봉인을 보는 테스트는
 * `deny`·`allow` 를 준다. 실제 목록이 필요하면 `resolvePathBoundary` 나 세션 실행기를 쓴다.
 */
import type { PathBoundary } from "../../src/contracts/security/path-tier.js";

export function testPathBoundary(
  home: string,
  lists: { readonly deny?: readonly string[]; readonly allow?: readonly string[] } = {},
): PathBoundary {
  return {
    spec: {
      writePaths: [home],
      denyWritePaths: [],
      denyReadPaths: [...(lists.deny ?? [])],
      allowReadPaths: [...(lists.allow ?? [])],
      denyOutboundPorts: [],
      denyOutboundNetwork: false,
      denyUnlinkPaths: [],
      denyUnlinkRoots: [],
      broadWrite: null,
      narrowRead: null,
    },
    grants: {
      home,
      ownSharedDir: null,
      sharedZone: { dir: "/nonexist-shared", userSkillsDir: "/nonexist-shared/skills" },
      readGrants: [],
      degraded: false,
      outsideAskable: true,
      bypass: null,
      tempZones: [],
    },
  };
}
