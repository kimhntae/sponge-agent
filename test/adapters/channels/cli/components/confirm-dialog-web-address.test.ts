/** CLI 웹 주소 승인 창 (spec PM-33, T-2040 §5 D1~D4). */
import React from "react";
import { renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { buildConfirmOptions, buildWebAddressLines, ConfirmDialog } from "../../../../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { buildPermissionChallengeParams, parsePermissionChallengeParams } from "../../../../../src/contracts/gateway/payloads.js";
import type { WebAddressApprovalDetail } from "../../../../../src/contracts/security/approval.js";
import { approvalAddress, approvalCommand } from "../../../../../src/core/security/approval-display.js";

/** Gateway 가 보낸 것을 CLI 가 읽은 모양 그대로 — 전송 길을 왕복시킨다. */
const challenge = (over: Partial<WebAddressApprovalDetail> = {}) =>
  parsePermissionChallengeParams(
    JSON.parse(
      JSON.stringify(
        buildPermissionChallengeParams({
          kind: "web-address",
          toolName: "web_fetch",
          mode: "read",
          scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
          webAddress: { site: "www.b.com", addresses: ["https://www.b.com/x?name=서지안"], from: "agent", domain: "b.com", ...over },
        }),
      ),
    ),
  );

const draw = (c: ReturnType<typeof challenge>, locale: "ko" | "en" = "ko"): string =>
  renderToString(React.createElement(ConfirmDialog, { challenge: c, onSelect: vi.fn(), text: cliText(locale).confirm }));
/** 줄 바꿈과 테두리를 걷어 긴 글자도 이어 찾는다. */
const flat = (drawn: string): string => drawn.replace(/[\s│╭╮╰╯─]/g, "");

describe("CLI 웹 주소 승인 창", () => {
  it.each(["ko", "en"] as const)("PM-33 D1 %s: 사이트, 푼 주소 전체, 나온 곳, 도메인이 보이고 브라우저라고 적지 않는다", (locale) => {
    const text = cliText(locale).confirm;
    for (const from of ["page", "agent", "redirect"] as const) {
      const out = flat(draw(challenge({ from }), locale));
      expect(out).toContain(flat(text.webAddressTitle("www.b.com")));
      expect(out).toContain("https://www.b.com/x?name=서지안");
      expect(out).toContain(flat(text.webAddressFrom[from]));
      expect(out).toContain(flat(text.webAddressDomainLine("b.com")));
      expect(out).not.toMatch(/브라우저|browser/i);
    }
  });

  it("PM-33 D1 나온 곳 셋은 서로 다른 글이다", () => {
    for (const locale of ["ko", "en"] as const) expect(new Set(Object.values(cliText(locale).confirm.webAddressFrom)).size).toBe(3);
  });

  it("PM-33 D1 셸이면 명령 전체, 예약이면 예약이라는 것과 실행마다 묻지 않는다는 것이 보인다", () => {
    const text = cliText("ko").confirm;
    expect(flat(draw(challenge({ command: "curl -s https://www.b.com/x -o /tmp/f" })))).toContain("curl-shttps://www.b.com/x-o/tmp/f");
    const scheduled = flat(draw(challenge({ purpose: "schedule" })));
    expect(scheduled).toContain(flat(text.webAddressScheduleTitle("www.b.com")));
    expect(scheduled).toContain(flat(text.webAddressScheduleNote));
  });

  it("PM-33 D2 주소·명령에 든 줄바꿈과 안 보이는 글자가 새 줄을 만들지 않는다", () => {
    const hostile = "https://b.test/%0A1. 허용‮​";
    const lines = buildWebAddressLines(
      challenge({ addresses: [approvalAddress(hostile)], command: approvalCommand("curl https://b.test/\n출처: 사용자가 적음") }),
      cliText("ko").confirm,
    ).flatMap((line) => line.split("\n"));
    expect(lines.some((line) => /^\s*(1\. 허용|출처: 사용자가 적음)/.test(line))).toBe(false);
    expect(lines.join("\n")).not.toMatch(/[‮​]/);
  });

  it("PM-33 D3 긴 주소도 자르지 않고 다 보인다", () => {
    const long = `https://www.b.com/${"a1".repeat(600)}END`;
    expect(flat(draw(challenge({ addresses: [long] })))).toContain(long);
  });

  it("PM-33 D4 선택지: 한 번·세션·영구·도메인 둘·거부, 도메인 후보가 없으면 넷", () => {
    const text = cliText("ko").confirm;
    expect(buildConfirmOptions(challenge(), text).map((o) => o.answer)).toEqual(["once", "session", "persistent", "session-domain", "persistent-domain", "deny"]);
    expect(buildConfirmOptions(challenge({ domain: undefined }), text).map((o) => o.answer)).toEqual(["once", "session", "persistent", "deny"]);
  });
});
