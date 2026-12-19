/**
 * T-1535 — `EnsureReport<T>` 의 갈래 인자 타입. 판정은 `pnpm typecheck:test` 가 한다.
 */
import { describe, expectTypeOf, it } from "vitest";
import type { EnsureReport } from "../../../src/entrypoints/sponge/commands/gateway.js";

type Argument<K extends keyof EnsureReport<number>> = Parameters<EnsureReport<number>[K]>[0];

describe("T-1535 Y1 — 갈래마다 받는 것이 다르다", () => {
  it("failed 는 문구, started·attached 는 그 상태의 결과", () => {
    expectTypeOf<Argument<"failed">>().toEqualTypeOf<string>();
    expectTypeOf<Argument<"started">["status"]>().toEqualTypeOf<"started">();
    expectTypeOf<Argument<"attached">["status"]>().toEqualTypeOf<"already" | "joined">();
  });
});

describe("T-1535 Y2 — 갈래를 하나라도 빼면 타입 오류다", () => {
  it("세 갈래가 모두 필수", () => {
    // @ts-expect-error `failed` 가 없다.
    const noFailed: EnsureReport<number> = { started: () => 0, attached: () => 0 };
    // @ts-expect-error `started` 가 없다.
    const noStarted: EnsureReport<number> = { failed: () => 1, attached: () => 0 };
    // @ts-expect-error `attached` 가 없다.
    const noAttached: EnsureReport<number> = { failed: () => 1, started: () => 0 };
    void [noFailed, noStarted, noAttached];
  });
});
