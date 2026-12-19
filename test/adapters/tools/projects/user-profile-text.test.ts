/**
 * 프로필을 승인 창 없이 썼을 때 사용자에게 가는 알림 문구 (명세 PM-20,
 * run 20261013_agent-harness-6-user-profile §5 UP-123). CLI 는 이 문장을 받은 그대로 보여 준다.
 */
import { describe, expect, it } from "vitest";
import { userProfileText, userProfileUpdatedNotice } from "../../../../src/adapters/tools/projects/user-profile-text.js";

describe("userProfileUpdatedNotice", () => {
  it("UP-123 뺀 줄과 넣은 줄이 있는 대로 들어간다 (한국어)", () => {
    expect(userProfileUpdatedNotice("ko", { remove: "- Name: 태", add: "- Name: 현태" })).toBe(
      "📝 사용자 프로필(USER.md)에 적었습니다\n− 뺀 줄: - Name: 태\n+ 넣은 줄: - Name: 현태",
    );
    expect(userProfileUpdatedNotice("ko", { add: "- Timezone: Asia/Seoul" })).toBe(
      "📝 사용자 프로필(USER.md)에 적었습니다\n+ 넣은 줄: - Timezone: Asia/Seoul",
    );
    expect(userProfileUpdatedNotice("ko", { remove: "- Name: 태" })).toBe(
      "📝 사용자 프로필(USER.md)에 적었습니다\n− 뺀 줄: - Name: 태",
    );
  });

  it("UP-123 영어 문구에는 한글이 없고 끼워 넣은 줄은 사용자의 말 그대로다", () => {
    const notice = userProfileUpdatedNotice("en", { remove: "- Name: 태", add: "- Name: 현태" });
    expect(notice).toBe("📝 Saved to your user profile (USER.md)\n− Removed: - Name: 태\n+ Added: - Name: 현태");
    const text = userProfileText("en");
    expect(/[가-힣]/.test([text.updated, text.removed(""), text.added("")].join(""))).toBe(false);
    expect(userProfileText("ko")).not.toBe(text);
  });
});
