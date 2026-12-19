import { describe, it, expect } from "vitest";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import type { PolicyContext } from "../../../src/contracts/security/tool-policy.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";

/** 미설정(undefined)도 하나의 축이다 — 정책은 이를 `NARROWEST_TRUST`로 취급한다. */
type SessionTrustValue = SessionTrust | undefined;

/**
 * 판정 매트릭스 스냅샷 — 이 파일의 목적은 "동작이 바뀌지 않았음"의 증명이다.
 *
 * `LayeredToolPolicyEngine` 생성자는 위치 인자를 받는데, 그중 여러 자리가
 * 구조적으로 동일한 `{ check(ctx): PolicyVerdict }` 형태라 서로 밀려 들어가도
 * TypeScript가 잡지 못한다. 즉 정책 조립이 어긋나도 typecheck는 초록불이고
 * 판정만 조용히 달라진다 — 보안 코드에서 최악의 실패 모드다.
 *
 * 그래서 실존 도구 전체 × isOwner × 신뢰 좌표 조합의 판정을 스냅샷으로 고정한다.
 * 조립이 어긋나면 이 스냅샷이 즉시 red가 된다.
 *
 * (2026-11-25 T-1506: 프로파일 축이 없어졌다. 남은 칸은 예전 `full` 칸과 판정이 글자까지 같다.)
 *
 * ⚠️ 이 스냅샷이 바뀌면 "테스트를 업데이트"하지 말고 **왜 판정이 달라졌는지**를
 *    먼저 규명할 것. 의도된 정책 변경이 아니라면 조립 버그다.
 */

/** 런타임에 실제로 등록되는 도구. `policy-reachability.test.ts`의 목록과 같다. */
// (`skill_run` 은 T-1179 에서 도구째 없어져 매트릭스에서 빠졌다.)
const TOOLS = ["bash", "web_fetch", "web_search"] as const;
const OWNER_VALUES = [true, false] as const;
/**
 * 신뢰 좌표는 두 축의 쌍이라 조합이 늘었다. 실존하는 세 칸 + 미설정을 전부 돈다.
 * `owner-only × deferred-owner`가 크론이며, 승격 전에는 존재하지 않던 행이다 —
 * PR①에서 이 행의 판정은 제3자와 **같아야** 한다(G2: 열리는 것은 개인층 읽기뿐).
 */
const TRUST_VALUES: readonly SessionTrustValue[] = [
  { reach: "owner-only", trust: "live-owner" },
  { reach: "owner-only", trust: "deferred-owner" },
  { reach: "third-party", trust: "third-party" },
  undefined,
];

function trustLabel(trust: SessionTrustValue): string {
  return trust ? `${trust.reach}/${trust.trust}` : "(unset)";
}

function makeEngine(): LayeredToolPolicyEngine {
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  });
}

function renderRow(toolName: string, isOwner: boolean, trust: SessionTrustValue): string {
  const context: PolicyContext = {
    toolName,
    channelId: "matrix",
    channelType: "cli",
    isOwner,
    ...(trust ? { sessionTrust: trust } : {}),
  };
  const decision = makeEngine().decide(context);
  const verdict =
    decision.verdict === "deny" ? `deny/${decision.layer}` : "allow";
  return `${toolName.padEnd(10)} | owner=${String(isOwner).padEnd(5)} | trust=${trustLabel(trust).padEnd(28)} | ${verdict}`;
}

function buildMatrix(): string[] {
  const rows: string[] = [];
  for (const toolName of TOOLS) {
    for (const isOwner of OWNER_VALUES) {
      for (const trust of TRUST_VALUES) {
        rows.push(renderRow(toolName, isOwner, trust));
      }
    }
  }
  return rows;
}

describe("정책 판정 매트릭스 (조립 회귀 방지)", () => {
  it("실존 도구 × isOwner × 신뢰 좌표 전 조합의 판정이 고정된다", () => {
    expect(buildMatrix().join("\n")).toMatchSnapshot();
  });

  it("매트릭스 크기가 차원 곱과 일치한다 — 조합 누락 방지", () => {
    expect(buildMatrix()).toHaveLength(TOOLS.length * OWNER_VALUES.length * TRUST_VALUES.length);
  });

  /**
   * owner 여부가 실존 도구의 판정을 가르지 않음을 고정한다.
   *
   * 제거된 owner 게이트가 no-op이었다는 사실의 근거였고, 앞으로는 owner 기반
   * 게이트가 **의도치 않게** 되살아나는 것을 막는 역할을 한다. 특권 도구를
   * 도입하며 owner 게이트를 다시 세운다면 이 테스트가 red가 되는 것이 맞다 —
   * 그때는 판정이 달라지는 조합을 확인하고 기대값을 갱신할 것.
   */
  it("isOwner 값은 실존 도구의 판정에 영향을 주지 않는다", () => {
    for (const toolName of TOOLS) {
      for (const trust of TRUST_VALUES) {
        const asOwner = renderRow(toolName, true, trust).split("|").pop();
        const asNonOwner = renderRow(toolName, false, trust).split("|").pop();
        expect(asNonOwner, `${toolName}/${trustLabel(trust)}`).toBe(asOwner);
      }
    }
  });
});
