/**
 * test/contracts/cron/delivery-outcome.types.test.ts
 *
 * 알림 배달의 결과(`DeliveryOutcome`)는 세 상태(`delivered`·`held`·`lost`)의 판별 유니온이라는 것을 타입 수준에서
 * 고정한다 (T-1227 DT-1). `switch(status)` 의 `never` 검사가 통과해야 하고 — 네 번째 상태가 생기면 `_exhaustive` 에서
 * 컴파일이 깨진다 — 상태 하나가 빠지면 그 `case` 가 "비교할 수 없는 타입" 오류가 된다.
 * `@ts-expect-error` 는 없는 상태를 만들 수 없다는 쪽을 지킨다. `pnpm typecheck` 가 이 파일을 본다.
 */
import { describe, expect, it } from "vitest";
import type { CronDeliveryPort, DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";

function describeOutcome(outcome: DeliveryOutcome): string {
  switch (outcome.status) {
    case "delivered":
      return `delivered:${outcome.landedKeys.join(",")}`;
    case "held":
      return "held";
    case "lost":
      return `lost:${outcome.reason}`;
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function _noFourthStatus(): DeliveryOutcome {
  // @ts-expect-error DeliveryOutcome 에는 세 상태뿐이다 — "dropped" 같은 네 번째 상태는 없다
  return { status: "dropped" };
}

function _lostNeedsReason(): DeliveryOutcome {
  // @ts-expect-error lost 는 사유를 싣는다 — 무로그 손실을 막는다
  return { status: "lost" };
}

function _portReturnsOutcome(): CronDeliveryPort {
  return {
    // @ts-expect-error 포트는 이제 대화 키(string)가 아니라 결과를 돌려준다
    deliver: async () => "project:daily:tg:7",
  };
}

describe("DeliveryOutcome (T-1227)", () => {
  it("T-1227 DT-1 세 상태가 판별 유니온이라 switch 가 빠짐없이 갈린다", () => {
    expect(describeOutcome({ status: "delivered", landedKeys: ["a", "b"] })).toBe("delivered:a,b");
    expect(describeOutcome({ status: "held" })).toBe("held");
    expect(describeOutcome({ status: "lost", reason: "boom" })).toBe("lost:boom");
    expect([_noFourthStatus, _lostNeedsReason, _portReturnsOutcome]).toHaveLength(3);
  });
});
