/**
 * 아무것도 막지 않는 `cron_create` 사전 점검 포트 — 점검 결과가 아니라 등록·노출·배선을 보는 테스트용.
 *
 * 세션 실행기의 `cron` 옵션이 registrar 와 dryRun 을 한 묶음으로 받으면서(2026-10-19, T-119) 점검 없이
 * 조립하는 길이 없어졌다. 막힌 도구가 없으면 `cron_create` 는 경고를 내지 않으므로, 전에 점검을 빼고
 * 만들던 픽스처는 이것으로 같은 결과 문자열을 얻는다.
 */
import type { CronDryRunPort, CronDryRunReport } from "../../src/contracts/cron/dry-run.js";

/** 승인한 사이트의 robots 확인 — 말할 것이 없다. */
export const noRobots: CronDryRunPort["checkRobots"] = async () => ({ robotsDisallowed: [], robotsUnchecked: [] });

export function passingDryRun(): CronDryRunPort {
  return { inspect: async () => ({ ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false }), checkRobots: noRobots };
}

/** 사전 점검이 끝난 보고 — 필수 필드를 전부 채우고 시험이 다루는 것만 덮어쓴다. */
export function okDryRunReport(
  overrides: Partial<Extract<CronDryRunReport, { ok: true }>> = {},
): Extract<CronDryRunReport, { ok: true }> {
  return {
    ok: true,
    blockedTools: [],
    unavailableTools: [],
    readsExternalContent: false,
    writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false,
    
    ...overrides,
  };
}
