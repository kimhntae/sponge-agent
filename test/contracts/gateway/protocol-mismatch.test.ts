import { describe, expect, it } from "vitest";
import {
  PROTOCOL_MISMATCH_MESSAGE,
  ProtocolMismatchDetailsSchema,
  buildProtocolMismatchDetails,
  parseProtocolMismatch,
} from "../../../src/contracts/gateway/protocol-mismatch.js";

// 이 파일은 프로토콜 번호를 참조하지 않는다 — 불일치 오류의 모양은 번호와 무관하게 고정이다(옛·새 빌드가 서로 읽는다).
const mismatch = (details: unknown): unknown => ({ code: "INVALID_REQUEST", message: "protocol mismatch", details });

describe("contracts/gateway/protocol-mismatch — 번호와 무관하게 고정된 불일치 오류", () => {
  it("C1-1 모양 고정: 메시지 상수와 details 스키마가 리터럴과 같다 (바꾸면 옛·새 빌드가 서로 못 읽는다)", () => {
    expect(PROTOCOL_MISMATCH_MESSAGE).toBe("protocol mismatch");
    expect(JSON.parse(JSON.stringify(ProtocolMismatchDetailsSchema))).toEqual({
      type: "object",
      required: ["expectedProtocol"],
      properties: {
        expectedProtocol: { type: "integer" },
        activity: {
          type: "object",
          required: ["activeRuns", "clients"],
          properties: {
            activeRuns: { type: "integer", minimum: 0 },
            clients: { type: "integer", minimum: 0 },
          },
        },
      },
    });
  });

  it("C1-2 새 모양은 값 그대로 읽힌다", () => {
    expect(parseProtocolMismatch(mismatch({ expectedProtocol: 1, activity: { activeRuns: 2, clients: 1 } }))).toEqual({
      expectedProtocol: 1,
      activity: { activeRuns: 2, clients: 1 },
    });
  });

  it("C1-3 옛 모양(expectedProtocol 만)도 읽히고 activity 는 없다", () => {
    const parsed = parseProtocolMismatch(mismatch({ expectedProtocol: 1 }));
    expect(parsed).toEqual({ expectedProtocol: 1 });
    expect(parsed && "activity" in parsed).toBe(false);
  });

  it("C1-4 추가 필드는 허용되고 버려진다", () => {
    expect(
      parseProtocolMismatch(mismatch({ expectedProtocol: 2, activity: { activeRuns: 0, clients: 0, extra: 1 }, future: "x" })),
    ).toEqual({ expectedProtocol: 2, activity: { activeRuns: 0, clients: 0 } });
  });

  it("C1-5 모양이 다르면 던지지 않고 undefined", () => {
    const bad: unknown[] = [
      {},
      { expectedProtocol: "1" },
      { expectedProtocol: 1.5 },
      { expectedProtocol: 1, activity: { activeRuns: -1, clients: 0 } },
      { expectedProtocol: 1, activity: { activeRuns: 0 } },
      null,
      [],
    ];
    for (const details of bad) expect(parseProtocolMismatch(mismatch(details))).toBeUndefined();
  });

  it("C3-4 메시지가 다르면 details 가 맞아도 불일치가 아니다", () => {
    expect(parseProtocolMismatch({ code: "INVALID_REQUEST", message: "unauthorized", details: { expectedProtocol: 1 } })).toBeUndefined();
    expect(parseProtocolMismatch(undefined)).toBeUndefined();
    expect(parseProtocolMismatch("protocol mismatch")).toBeUndefined();
  });

  it("C1-6 빌더 → 파서 왕복, activity 미지정이면 키가 없다", () => {
    const withActivity = buildProtocolMismatchDetails(3, { activeRuns: 1, clients: 2 });
    expect(parseProtocolMismatch(mismatch(withActivity))).toEqual(withActivity);
    const without = buildProtocolMismatchDetails(3, undefined);
    expect("activity" in without).toBe(false);
    expect(parseProtocolMismatch(mismatch(without))).toEqual({ expectedProtocol: 3 });
  });
});
