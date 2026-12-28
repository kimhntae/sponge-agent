/** T-2229 — 턴 사진 id 의 모양: 만든 것만 읽히고, 폴더 밖을 가리킬 수 있는 것은 모두 거부한다. */
import { describe, expect, it } from "vitest";
import { parseTurnPictureId, turnPictureId } from "../../../src/core/sessions/turn-picture-id.js";
import { planDateFolderRemovals } from "../../../src/core/system-jobs/retention.js";

const AT = new Date("2026-12-24T03:04:05.678Z");

describe("T-2229 턴 사진 id", () => {
  it("S1 UTC 날짜 폴더와 시각·난수·확장자이고, 되읽으면 같은 조각이다", () => {
    const id = turnPictureId(AT, "0a1b2c3d", "image/jpeg");
    expect(id).toBe("2026-12-24/03-04-05-678-0a1b2c3d.jpg");
    expect(parseTurnPictureId(id)).toEqual({ day: "2026-12-24", file: "03-04-05-678-0a1b2c3d.jpg", mimeType: "image/jpeg" });
    expect(parseTurnPictureId(turnPictureId(AT, "0a1b2c3d", "image/png"))?.mimeType).toBe("image/png");
  });

  it.each([
    "../x.jpg",
    "2026-12-24/../../x.jpg",
    "/etc/2026-12-24/03-04-05-678-0a1b2c3d.jpg",
    "2026-12-24\\03-04-05-678-0a1b2c3d.jpg",
    "2026-12-24/03-04-05-678-0a1b2c3d.jpg\0",
    "",
    "2026-12-24/03-04-05-678-0a1b2c3d.webp",
    "2026-12-24",
    "2026-12-24/",
    "\n2026-12-24/03-04-05-678-0a1b2c3d.jpg",
    "2026-12-24/03-04-05-678-0a1b2c3d.jpg\n",
  ])("S2 %j 는 id 가 아니다", (id) => {
    expect(parseTurnPictureId(id)).toBeUndefined();
  });

  it("S6 날짜 폴더 이름을 기한 삭제가 날짜로 알아본다", () => {
    const [day] = turnPictureId(AT, "0a1b2c3d", "image/jpeg").split("/");
    expect(planDateFolderRemovals([day!], { maxAgeDays: 1 }, AT.getTime() + 5 * 86_400_000)).toEqual([day]);
  });
});
