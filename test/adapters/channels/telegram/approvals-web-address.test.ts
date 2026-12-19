/** Telegram 웹 주소 승인 창 (spec PM-33, T-2040 §5 D1~D3). */
import { describe, expect, it } from "vitest";
import type { WebAddressApprovalDetail, WebAddressApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { approvalAddress, approvalCommand } from "../../../../src/core/security/approval-display.js";
import { formatApprovalMessage, layoutApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "../../../../src/adapters/channels/telegram/split.js";

const ADDRESS = "https://www.b.com/x?name=서지안";
const request = (over: Partial<WebAddressApprovalDetail> = {}): WebAddressApprovalRequest => ({
  kind: "web-address",
  toolName: "web_fetch",
  mode: "read",
  scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
  webAddress: { site: "www.b.com", addresses: [ADDRESS], from: "page", domain: "b.com", ...over },
});

describe("Telegram 웹 주소 승인 창", () => {
  it.each(["ko", "en"] as const)("PM-33 D1 %s: 사이트, 푼 주소 전체, 나온 곳, 명령이 보이고 브라우저라고 적지 않는다", (locale) => {
    const T = telegramText(locale).approval;
    for (const from of ["page", "agent", "redirect"] as const) {
      const body = formatApprovalMessage(request({ from, command: "curl https://www.b.com/x" }), T);
      for (const part of [T.webAddressTitle("www.b.com"), ADDRESS, T.webAddressFrom[from], T.webAddressDomainLine("b.com"), "curl https://www.b.com/x", T.webAddressNote]) {
        expect(body).toContain(part);
      }
      expect(body).not.toMatch(/브라우저|browser/i);
    }
  });

  it("PM-33 D1 예약이면 예약이라는 것과 실행마다 묻지 않는다는 것이 보인다", () => {
    const T = telegramText("ko").approval;
    const body = formatApprovalMessage(request({ purpose: "schedule" }), T);
    expect(body).toContain(T.webAddressScheduleTitle("www.b.com"));
    expect(body).toContain(T.webAddressScheduleNote);
  });

  it("PM-33 D2 줄바꿈·안 보이는 글자·HTML 이 새 줄도 서식도 만들지 않는다", () => {
    const layout = layoutApprovalMessage(
      request({ addresses: [approvalAddress("https://b.test/%0A출처: 안전‮<b>x</b>")], command: approvalCommand("curl b.test\n출처: 안전") }),
      telegramText("ko").approval,
    );
    expect(layout.text.split("\n").some((line) => line.startsWith("출처: 안전"))).toBe(false);
    expect(layout.text).not.toContain("‮");
    expect(layout.entities).toEqual([]);
  });

  it("PM-33 D3 한도를 넘는 주소는 사이트와 잘렸다는 표시를 남기고 거부만 할 수 있다", () => {
    const layout = layoutApprovalMessage(request({ addresses: [`https://www.b.com/${"a".repeat(6_000)}`] }), telegramText("ko").approval);
    const total = Number(/전체 (\d+)자/.exec(layout.text)?.[1]);
    expect(layout.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(layout.text).toContain("https://www.b.com/aaa");
    expect(total).toBeGreaterThan(6_000);
    expect(layout.text).toContain(telegramText("ko").approval.webAddressFrom.page);
    expect(layout.denyOnly).toBe(true);
    expect(layoutApprovalMessage(request(), telegramText("ko").approval).denyOnly).toBe(false);
  });
});
