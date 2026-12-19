// T-1227 — 다른 프로젝트 방에 보관됐다고 알리는 한 줄은 종류를 따른다: 예약 결과는 예전 문구, 안내(notice)는 "안내" 문구.
import { describe, expect, it } from "vitest";
import { cronText } from "../../../src/app/cron/cron-text.js";
import { NOTICE_KIND_POLICY } from "../../../src/contracts/gateway/missed-notifications.js";

describe("cronText.heldNotice (T-1227)", () => {
  it("T-1227 HN-1 예약 결과의 보류 문구는 변경 전과 같다(ko·en)", () => {
    expect(cronText("ko").heldNotice("daily")).toBe(
      "📬 [daily] 예약 결과 1건 보관됨 — /project use daily 로 확인 (봇의 토픽 모드를 켜면 프로젝트별 토픽으로 받아요)",
    );
    expect(cronText("en").heldNotice("daily")).toBe(
      "📬 [daily] 1 scheduled result saved — check it with /project use daily (turn on the bot's topic mode to get results in each project's topic)",
    );
  });

  it("T-1227 HN-2 안내의 보류 문구는 결과 문구와 다르고 프로젝트 이름을 담는다(ko·en)", () => {
    for (const locale of ["ko", "en"] as const) {
      const notice = cronText(locale).heldNoticeNotice("daily");
      expect(notice).not.toBe(cronText(locale).heldNotice("daily"));
      expect(notice).toContain("daily");
      expect(notice).not.toContain("{{");
    }
    expect(cronText("ko").heldNoticeNotice("daily")).toContain("안내");
  });

  it("T-1227 HN-2 보안 경고는 보류 문구가 없다(heldCopy: null) — 보관되지 않는 종류", () => {
    expect(NOTICE_KIND_POLICY.securityAlert.heldCopy).toBeNull();
    expect(NOTICE_KIND_POLICY.securityAlert.holdable).toBe(false);
    expect(NOTICE_KIND_POLICY.cronResult.heldCopy).toBe("result");
    expect(NOTICE_KIND_POLICY.notice.heldCopy).toBe("notice");
  });
});
