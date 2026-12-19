import { describe, it, expect } from "vitest";
import {
  resolveChatAdmission,
  type ChatAdmissionInput,
} from "../../../src/core/routing/chat-admission.js";

const OWNER_DM = { admitted: true, via: "owner-dm" };
const ALLOWLIST = { admitted: true, via: "allowlist" };
const BLOCKED = { admitted: false };

function admit(
  ownerVerified: boolean,
  isDirect: boolean,
  chatId: number | undefined,
  allowed: readonly number[] | undefined,
) {
  return resolveChatAdmission({
    ownerVerified,
    isDirect,
    chatId,
    ...(allowed !== undefined ? { allowedChatIds: new Set(allowed) } : {}),
  });
}

describe("resolveChatAdmission", () => {
  it("A1: owner 1:1 DM은 목록이 비어도 입장한다", () => {
    expect(admit(true, true, 100, [])).toEqual(OWNER_DM);
  });

  it("A3: owner 1:1 DM이라도 chatId가 없으면 차단한다 (chatId 검사가 최우선)", () => {
    expect(admit(true, true, undefined, [])).toEqual(BLOCKED);
  });

  it("A4: owner가 허용 그룹에서 말하면 allowlist로 입장한다", () => {
    expect(admit(true, false, 200, [200])).toEqual(ALLOWLIST);
  });

  it("A5: owner가 미허용 그룹에서 말하면 차단한다", () => {
    expect(admit(true, false, 300, [200])).toEqual(BLOCKED);
  });

  it("A6: 빈 목록이면 owner의 그룹 발화도 차단한다", () => {
    expect(admit(true, false, 300, [])).toEqual(BLOCKED);
  });

  it("A7: 타인 DM은 차단한다", () => {
    expect(admit(false, true, 300, [])).toEqual(BLOCKED);
  });

  it("A8: 허용 목록에 있는 타인 DM은 입장한다", () => {
    expect(admit(false, true, 300, [300])).toEqual(ALLOWLIST);
  });

  it("A9: 허용 그룹의 타인 발화는 입장한다", () => {
    expect(admit(false, false, 200, [200])).toEqual(ALLOWLIST);
  });

  it("A10: 미허용 그룹의 타인 발화는 차단한다", () => {
    expect(admit(false, false, 300, [200])).toEqual(BLOCKED);
  });

  it("A11: chatId가 없으면 차단한다 (fail-closed)", () => {
    expect(admit(false, false, undefined, [200])).toEqual(BLOCKED);
  });

  it("A12: 음수 그룹 ID는 정확히 일치할 때만 입장한다", () => {
    expect(admit(false, false, -1001234, [-1001234])).toEqual(ALLOWLIST);
    expect(admit(false, false, 1001234, [-1001234])).toEqual(BLOCKED);
  });

  it("A13: chatId 0을 falsy로 오판하지 않는다", () => {
    expect(admit(false, true, 0, [])).toEqual(BLOCKED);
    expect(admit(false, true, 0, [0])).toEqual(ALLOWLIST);
    expect(admit(true, true, 0, [])).toEqual(OWNER_DM);
  });

  it("A14: 목록 미전달은 빈 목록과 같다 — 예외 없이 차단한다", () => {
    expect(admit(false, false, 200, undefined)).toEqual(BLOCKED);
    expect(admit(true, true, 100, undefined)).toEqual(OWNER_DM);
  });

  it("타입 밖 입력은 차단한다 (fail-closed)", () => {
    // 호출부는 채널이 준 값을 넘기므로 타입이 런타임을 보장하지 못한다.
    for (const bogus of [null, "100", NaN, Infinity, 1.5]) {
      const input = {
        ownerVerified: true,
        isDirect: true,
        chatId: bogus,
        allowedChatIds: new Set([100]),
      } as unknown as ChatAdmissionInput;
      expect(resolveChatAdmission(input)).toEqual(BLOCKED);
    }
    const truthy = {
      ownerVerified: "yes",
      isDirect: 1,
      chatId: 100,
    } as unknown as ChatAdmissionInput;
    expect(resolveChatAdmission(truthy)).toEqual(BLOCKED);
  });
});
