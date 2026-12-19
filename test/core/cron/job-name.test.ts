import { describe, it, expect } from "vitest";
import { cronJobName, isDerivedName, nameIsAuto, CRON_JOB_NAME_MAX } from "../../../src/core/cron/job-name.js";

const LEGACY_PREFIX = "cron: ";
// T-264: the stored name carries no prefix — the whole name is the part the length rule governs.
const part = (name: string): string => {
  expect(name.startsWith(LEGACY_PREFIX)).toBe(false);
  return name;
};
const len = (s: string): number => [...s].length;

describe("cronJobName (T-261)", () => {
  it("N1 짧은 한 문장은 그대로", () => {
    expect(cronJobName("뉴스 모아줘")).toBe("뉴스 모아줘");
  });

  it("N2 여러 문장이면 첫 문장 — 마침표를 남긴다", () => {
    expect(cronJobName("뉴스 모아줘. 그리고 텔레그램으로 보내라")).toBe("뉴스 모아줘.");
  });

  it("N3 ! ? 。 도 문장 끝", () => {
    expect(cronJobName("확인해? 다음")).toBe("확인해?");
    expect(cronJobName("가자! 다음")).toBe("가자!");
    expect(cronJobName("終わり。次")).toBe("終わり。");
  });

  it("N4 소수점은 문장 끝이 아니다", () => {
    expect(cronJobName("버전 3.5 확인해. 둘째")).toBe("버전 3.5 확인해.");
  });

  it("N5 도메인의 점은 문장 끝이 아니다", () => {
    expect(cronJobName("naver.com 에서 기사 모아")).toBe("naver.com 에서 기사 모아");
  });

  it("N6 줄바꿈이 첫 문장 경계", () => {
    expect(cronJobName("첫 줄 지시\n둘째 줄")).toBe("첫 줄 지시");
  });

  it("N7 공백을 접고 앞뒤를 다듬는다", () => {
    expect(cronJobName("  a\t\t b  ")).toBe("a b");
  });

  it("N8 긴 문장은 단어 경계에서 자르고 … 를 붙인다", () => {
    // 16 words of 4 letters joined by spaces = 79 code points, one sentence.
    const longer = Array.from({ length: 16 }, (_, i) => `w${String(i).padStart(3, "0")}`).join(" ");
    const name = part(cronJobName(longer));
    expect(len(name)).toBeLessThanOrEqual(CRON_JOB_NAME_MAX);
    expect(name.endsWith("…")).toBe(true);
    const kept = name.slice(0, -1);
    expect(longer.startsWith(kept)).toBe(true);
    expect(longer[kept.length]).toBe(" ");
    expect(kept.endsWith(" ")).toBe(false);
  });

  it("N9 공백 없는 긴 텍스트는 59자 + …", () => {
    expect(part(cronJobName("가".repeat(100)))).toBe(`${"가".repeat(59)}…`);
  });

  it("N10 이모지를 반으로 가르지 않는다", () => {
    const name = cronJobName("😀".repeat(70));
    // Well-formed: no lone surrogate (String.prototype.isWellFormed is past this repo's TS lib target).
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(name)).toBe(false);
    expect(part(name)).toBe(`${"😀".repeat(59)}…`);
  });

  it("N11 정확히 60자는 그대로", () => {
    const text = "나".repeat(60);
    expect(part(cronJobName(text))).toBe(text);
  });

  it("N12 61자는 59자 + …", () => {
    expect(part(cronJobName("나".repeat(61)))).toBe(`${"나".repeat(59)}…`);
  });

  it("N13 name 이 있으면 그것을 쓴다", () => {
    expect(cronJobName("아주 긴 지시문이다. 여러 문장이다.", "아침 뉴스")).toBe("아침 뉴스");
  });

  it("N14 name 에는 첫 문장 규칙을 적용하지 않는다", () => {
    expect(cronJobName("지시", "A. B")).toBe("A. B");
  });

  it("N15 name 에도 길이 규칙과 공백 접기를 적용한다", () => {
    const longName = Array.from({ length: 16 }, () => "abcd").join(" ");
    const name = part(cronJobName("지시", longName));
    expect(len(name)).toBeLessThanOrEqual(CRON_JOB_NAME_MAX);
    expect(name.endsWith("…")).toBe(true);
    const kept = name.slice(0, -1);
    expect(longName.startsWith(kept)).toBe(true);
    expect(longName[kept.length]).toBe(" ");
    expect(cronJobName("지시", "x\n  y")).toBe("x y");
  });

  it("N16 공백뿐인 name 은 지시문에서 만든 이름으로 대체", () => {
    expect(cronJobName("뉴스 모아줘", "   ")).toBe("뉴스 모아줘");
  });

  it("N17 같은 입력이면 같은 결과", () => {
    const p = "뉴스 모아줘. 그리고 보내라";
    expect(cronJobName(p)).toBe(cronJobName(p));
    expect(cronJobName(p, "이름")).toBe(cronJobName(p, "이름"));
  });
});

describe("cronJobName — 접두사 없음 (T-264)", () => {
  it("T-264 P1·P2 지시문·name 어느 쪽이든 접두사가 없다", () => {
    expect(cronJobName("뉴스 모아줘")).toBe("뉴스 모아줘");
    expect(cronJobName("지시", "아침 뉴스")).toBe("아침 뉴스");
  });

  it("T-264 P3 공백 없는 200자 지시문도 상한 안이고 접두사가 없다", () => {
    const name = cronJobName("가".repeat(200));
    expect(len(name)).toBeLessThanOrEqual(CRON_JOB_NAME_MAX);
    expect(name.startsWith(LEGACY_PREFIX)).toBe(false);
  });

  it("T-264 P5 55자·60자 이름은 예전 접두사 몫만큼 더 깎이지 않는다", () => {
    expect(cronJobName("다".repeat(55))).toBe("다".repeat(55));
    expect(cronJobName("지시", "라".repeat(60))).toBe("라".repeat(60));
  });
});

describe("T-310 isDerivedName · nameIsAuto", () => {
  const p = "경제 기사를 모아 요약해줘. 그리고 보내줘.";
  it("C1–C3 isDerivedName: 없음·공백은 파생, 사용자 이름은 아님", () => {
    expect(isDerivedName(undefined)).toBe(true);
    expect(isDerivedName("   ")).toBe(true);
    expect(isDerivedName("")).toBe(true);
    expect(isDerivedName("아침 요약")).toBe(false);
  });
  // A stored job carries more fields than nameIsAuto reads; pass it whole, as cron_update does.
  const auto = (job: { name: string; nameAuto?: boolean; prompt: string }): boolean => nameIsAuto(job);
  it("C4 기록된 nameAuto 가 이름 비교보다 앞선다", () => {
    expect(auto({ name: cronJobName(p), nameAuto: false, prompt: p })).toBe(false);
    expect(auto({ name: "아무거나", nameAuto: true, prompt: p })).toBe(true);
  });
  it("C5 nameAuto 기록이 없으면 이름이 지시문에서 지은 것이어도 자동이 아니다 (T-1731)", () => {
    expect(auto({ name: cronJobName(p), prompt: p })).toBe(false);
    expect(auto({ name: "내가 지은 이름", prompt: p })).toBe(false);
  });
});
