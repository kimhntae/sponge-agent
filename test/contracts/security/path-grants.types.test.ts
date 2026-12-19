/**
 * `ListedGrant` 의 적용 여부와 이유가 타입으로 묶인다는 것을 고정한다 (T-1246 design §5 C4·S5).
 * `@ts-expect-error` 양방향 게이트(`pnpm typecheck:test`) — 묶음이 풀리면 삼킬 오류가 없어져 typecheck 가 실패한다.
 */
import { describe, expectTypeOf, it } from "vitest";
import type { GrantNotAppliedReason, ListedGrant } from "../../../src/contracts/security/path-grants.js";
import { PathGrantStore } from "../../../src/app/security/path-grant-store.js";

const row = { n: 1, path: "/o", mode: "read", scope: "persistent" } as const;

describe("ListedGrant — 적용 여부와 이유 (T-1246)", () => {
  it("C4 이유는 정확히 stale·sealed 이고, 적용 안 됨에만 있다", () => {
    expectTypeOf<GrantNotAppliedReason>().toEqualTypeOf<"stale" | "sealed">();
    const ok: ListedGrant = { ...row, applied: true };
    const dropped: ListedGrant = { ...row, applied: false, reason: "stale" };
    void ok;
    void dropped;
    // @ts-expect-error — 적용 안 됨에는 이유가 있어야 한다
    const noReason: ListedGrant = { ...row, applied: false };
    // @ts-expect-error — 적용 중인 행에는 이유가 없다
    const reasonOnApplied: ListedGrant = { ...row, applied: true, reason: "stale" };
    // @ts-expect-error — 정해진 이유 둘뿐이다
    const otherReason: ListedGrant = { ...row, applied: false, reason: "other" };
    void noReason;
    void reasonOnApplied;
    void otherReason;
  });

  it("S5 PathGrantStore 는 적용 안 됨 포트 없이 만들 수 없다", () => {
    const manifests = {
      loadManifest: () => ({ ok: false as const, reason: "missing" }),
      updateManifest: () => ({ ok: false as const, reason: "x" }),
    };
    // @ts-expect-error — notApplied 는 필수다(빠지면 모든 행이 적용 중으로 보인다)
    const store = () => new PathGrantStore({ manifests });
    void store;
  });
});
