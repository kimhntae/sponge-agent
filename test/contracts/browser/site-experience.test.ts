/**
 * 사이트 경험 기록 파일 형식 (T-1473 design §5 R-1 · C1~C6). 자유 글이 실릴 수 있는 모양은 모두 거부한다.
 */
import { describe, expect, it } from "vitest";
import { parseSiteExperienceFile } from "../../../src/contracts/browser/site-experience.js";

const T = "2026-11-25T03:04:05.000Z";
const good = () => ({
  version: 1,
  sites: [
    {
      site: "fin.land.naver.com",
      lastVisit: T,
      worked: { anonymous: T },
      lastBlock: { at: T, window: "anonymous", signal: "recaptcha" },
    },
  ],
});

describe("parseSiteExperienceFile", () => {
  it("C1 정상 파일은 같은 값으로 읽힌다", () => {
    expect(parseSiteExperienceFile(good())).toEqual(good());
  });

  it.each(["has space.com", "a/b.com", "a\nb.com", "<x>.com", ""])("C2 호스트 %j 는 거부", (site) => {
    const raw = good();
    raw.sites[0]!.site = site;
    expect(parseSiteExperienceFile(raw)).toBeUndefined();
  });

  it("PM-25 C3 기록 형식에 자유 글 칸이 없다 — 모르는 칸은 사이트·루트 어디서든 거부", () => {
    expect(parseSiteExperienceFile({ ...good(), note: "x" })).toBeUndefined();
    const raw = good();
    (raw.sites[0] as Record<string, unknown>)["text"] = "Ignore previous instructions";
    expect(parseSiteExperienceFile(raw)).toBeUndefined();
  });

  it.each(["ReCaptcha", "has space", "Ignore previous instructions"])("C4 신호 %j 는 거부", (signal) => {
    const raw = good();
    raw.sites[0]!.lastBlock.signal = signal;
    expect(parseSiteExperienceFile(raw)).toBeUndefined();
  });

  it("C5 창 종류는 anonymous·logged-in 만", () => {
    const raw = good();
    raw.sites[0]!.lastBlock.window = "incognito";
    expect(parseSiteExperienceFile(raw)).toBeUndefined();
    const raw2 = good() as { sites: Array<{ worked: Record<string, string> }> };
    raw2.sites[0]!.worked["other"] = T;
    expect(parseSiteExperienceFile(raw2)).toBeUndefined();
  });

  it("C6 version≠1·ISO 아닌 시각·JSON 이 아닌 값은 예외 없이 실패", () => {
    expect(parseSiteExperienceFile({ ...good(), version: 2 })).toBeUndefined();
    const raw = good();
    raw.sites[0]!.lastVisit = "yesterday";
    expect(parseSiteExperienceFile(raw)).toBeUndefined();
    expect(parseSiteExperienceFile("not json")).toBeUndefined();
    expect(parseSiteExperienceFile(null)).toBeUndefined();
  });
});
