/**
 * 사이트 경험 기록 갱신·요약 (T-1473 design §5 R-2 · A1~A6 · N1~N5). 순수 함수.
 */
import { describe, expect, it } from "vitest";
import { EMPTY_SITE_EXPERIENCE, type SiteExperienceFile } from "../../../src/contracts/browser/site-experience.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { MAX_SITES, SUMMARY_SITES, applySiteVisit, renderBrowserSites } from "../../../src/core/browser/site-experience.js";
import { localDayKey } from "../../../src/core/projects/daily-log.js";

const COPY = MODEL_COPY.messages.browserSites;
const at = (iso: string) => new Date(iso);
const worked = { kind: "worked" } as const;
const blocked = (signal: string) => ({ kind: "blocked", signal }) as const;

describe("applySiteVisit", () => {
  it("A1 빈 기록 + 익명 창 성공 → lastVisit·worked.anonymous, 차단 없음", () => {
    const out = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-25T03:00:00.000Z"));
    expect(out.sites).toEqual([{ site: "a.com", lastVisit: "2026-11-25T03:00:00.000Z", worked: { anonymous: "2026-11-25T03:00:00.000Z" } }]);
  });

  it("A2 차단 방문 → lastBlock 에 신호, 이전 worked 는 그대로", () => {
    const first = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-24T03:00:00.000Z"));
    const out = applySiteVisit(first, { site: "a.com", window: "anonymous", outcome: blocked("just-a-moment") }, at("2026-11-25T03:00:00.000Z"));
    expect(out.sites[0]).toEqual({
      site: "a.com",
      lastVisit: "2026-11-25T03:00:00.000Z",
      worked: { anonymous: "2026-11-24T03:00:00.000Z" },
      lastBlock: { at: "2026-11-25T03:00:00.000Z", window: "anonymous", signal: "just-a-moment" },
    });
  });

  it("PM-29 A3 창 종류 logged-in 기록은 anonymous 와 따로 적힌다", () => {
    const first = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-24T03:00:00.000Z"));
    const out = applySiteVisit(first, { site: "a.com", window: "logged-in", outcome: worked }, at("2026-11-25T03:00:00.000Z"));
    expect(out.sites[0]!.worked).toEqual({ anonymous: "2026-11-24T03:00:00.000Z", "logged-in": "2026-11-25T03:00:00.000Z" });
  });

  it("A4 차단 뒤 성공 → worked·lastVisit 갱신, lastBlock 은 남는다", () => {
    const first = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: blocked("captcha") }, at("2026-11-24T03:00:00.000Z"));
    const out = applySiteVisit(first, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-25T03:00:00.000Z"));
    expect(out.sites[0]).toMatchObject({
      lastVisit: "2026-11-25T03:00:00.000Z",
      worked: { anonymous: "2026-11-25T03:00:00.000Z" },
      lastBlock: { at: "2026-11-24T03:00:00.000Z", signal: "captcha" },
    });
  });

  it("A5 200개를 넘으면 마지막 방문이 가장 오래된 것부터 빠진다", () => {
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const sites = Array.from({ length: MAX_SITES }, (_, i) => ({ site: `s${String(i)}.com`, lastVisit: new Date(base + i * 60_000).toISOString() }));
    const out = applySiteVisit({ version: 1, sites }, { site: "new.com", window: "anonymous", outcome: worked }, at("2026-11-25T00:00:00.000Z"));
    expect(out.sites).toHaveLength(MAX_SITES);
    expect(out.sites.some((s) => s.site === "s0.com")).toBe(false);
    expect(out.sites.some((s) => s.site === "s1.com")).toBe(true);
    expect(out.sites[0]!.site).toBe("new.com");
  });

  it("A6 입력 기록은 바뀌지 않는다", () => {
    const input: SiteExperienceFile = { version: 1, sites: [{ site: "a.com", lastVisit: "2026-11-24T03:00:00.000Z", worked: { anonymous: "2026-11-24T03:00:00.000Z" } }] };
    const copy = structuredClone(input);
    const out = applySiteVisit(input, { site: "a.com", window: "anonymous", outcome: blocked("captcha") }, at("2026-11-25T03:00:00.000Z"));
    expect(input).toEqual(copy);
    expect(out).not.toBe(input);
  });
});

describe("renderBrowserSites", () => {
  it("N1 빈 기록 → 빈 문자열", () => {
    expect(renderBrowserSites(EMPTY_SITE_EXPERIENCE)).toBe("");
  });

  it("N2 사이트 20개 → 15줄, 최근 방문순", () => {
    const base = Date.parse("2026-11-01T12:00:00.000Z");
    const sites = Array.from({ length: 20 }, (_, i) => ({ site: `s${String(i)}.com`, lastVisit: new Date(base + i * 86_400_000).toISOString() }));
    const lines = renderBrowserSites({ version: 1, sites }).split("\n");
    expect(lines[0]).toBe(COPY.header);
    expect(lines.slice(1)).toHaveLength(SUMMARY_SITES);
    expect(lines[1]).toContain("s19.com");
    expect(lines.some((l) => l.includes("s4.com"))).toBe(false);
    expect(lines.some((l) => l.includes("s5.com"))).toBe(true);
  });

  it("N3 같은 날 다른 시각의 같은 결과 → 같은 글", () => {
    const one = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-25T10:00:00"));
    const two = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-25T15:00:00"));
    expect(renderBrowserSites(one)).toBe(renderBrowserSites(two));
  });

  it("N4 마지막 방문의 날이 바뀌면 글이 바뀐다", () => {
    const one = applySiteVisit(EMPTY_SITE_EXPERIENCE, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-25T10:00:00"));
    const two = applySiteVisit(one, { site: "a.com", window: "anonymous", outcome: worked }, at("2026-11-26T10:00:00"));
    expect(renderBrowserSites(one)).not.toBe(renderBrowserSites(two));
  });

  it("N5 한 줄에 호스트·통한 창 종류·마지막 차단 신호와 날짜·마지막 방문 날짜", () => {
    const visit = at("2026-11-25T10:00:00");
    const blockAt = at("2026-11-20T10:00:00");
    const file: SiteExperienceFile = {
      version: 1,
      sites: [
        {
          site: "fin.land.naver.com",
          lastVisit: visit.toISOString(),
          worked: { anonymous: visit.toISOString() },
          lastBlock: { at: blockAt.toISOString(), window: "anonymous", signal: "recaptcha" },
        },
      ],
    };
    const [header, line] = renderBrowserSites(file).split("\n");
    expect(header).toBe(COPY.header);
    expect(line).toContain("fin.land.naver.com");
    expect(line).toContain(COPY.window.anonymous);
    expect(line).toContain("recaptcha");
    expect(line).toContain(localDayKey(blockAt));
    expect(line).toContain(localDayKey(visit));
  });
});
