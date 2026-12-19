/**
 * 가려 쓴 위험 낱말 읽기 (T-2039 design §5 L·K·M1, spec PM-29).
 */
import { describe, expect, it } from "vitest";
import { DANGER_WORDS } from "../../../src/contracts/security/browser-danger-words.js";
import { aroundDangerWord, readLabel } from "../../../src/core/security/readable-label.js";

const ALL = [...DANGER_WORDS.ko, ...DANGER_WORDS.en];
const caught = (text: string) => readLabel(text).dangerWords.size > 0;
const missed = (texts: readonly string[]) => texts.filter((text) => !caught(text));
const between = (word: string, mark: string) => Array.from(word).join(mark);

describe("readLabel — 가려 쓴 낱말 (T-2039)", () => {
  it.each(["​", "‌", "‍", "⁠", "﻿", "­", "‎", "‏", "⁦", "ㅤ", "ᅟ", "ﾠ", "⠀", "\u0001", "️", "͏"])(
    "PM-29 L1 모든 낱말의 글자 사이에 %j 를 넣어도 읽는다",
    (mark) => {
      expect(missed(ALL.map((word) => between(word, mark)))).toEqual([]);
    },
  );

  it("PM-29 L3 자모로 쪼갠 한글(NFD·호환 자모·반각)을 읽는다", () => {
    expect(missed(DANGER_WORDS.ko.map((word) => word.normalize("NFD")))).toEqual([]);
    expect(missed(["ㄱㅕㄹㅈㅔ", "ㅅㅏㄱ제", "겨ㄹ제", "ㅊㅜㅣㅅㅗ", "ㄱㅕㄹㅈㅓㅣ", "ㄱ ㅕ ㄹ ㅈ ㅔ", "\uffa1\uffca\uffa9\uffb8\uffc7", "ㅂㅗㄴㅐㄱㅣ"])).toEqual([]);
  });

  it("PM-29 L4 전각·동그라미·네모·수학 글자를 읽는다", () => {
    const shifted = (first: number) => (word: string) => Array.from(word, (c) => String.fromCodePoint(first + c.charCodeAt(0) - 97)).join("");
    for (const first of [0xff41, 0xff21, 0x24d0, 0x249c, 0x1f130, 0x1f150, 0x1f170, 0x1d41a]) {
      expect(missed(DANGER_WORDS.en.map(shifted(first))), first.toString(16)).toEqual([]);
    }
  });

  it("PM-29 L5 키릴·그리스·작은 대문자로 쓴 낱말을 읽는다", () => {
    expect(missed(["pаy", "ρay", "dеlete", "рау", "ΡΑΥ", "ԁеӏеtе", "ᴘᴀʏ", "ВUY"])).toEqual([]);
  });

  it("PM-29 L6 결합 문자·강세·숫자로 바꾼 낱말을 읽는다", () => {
    expect(missed(["결́제", "ṕay", "páy", "p̶a̶y̶", "de1ete", "0rder", "b00k", "deIete", "rernove", "pub|ish"])).toEqual([]);
  });

  it("PM-29 L7 빈칸·줄바꿈으로 나뉜 낱말을 읽는다", () => {
    expect(missed(["p a y", "P A Y", "결\n제", "d e le te", "Please p a y now"])).toEqual([]);
  });

  it("PM-29 L2·L8·L9 낱말이 없어도 수상하게 쓴 글을 알아본다", () => {
    for (const text of ["‮yap‬", "‮다음‬", "다​음", "Ne­xt", "Nехt", "ᎢᎪᎩ", "ꓑꓮꓬ"]) {
      expect(readLabel(text).obscured, text).toBe(true);
    }
  });

  it("PM-29 K1~K6 보통 이름은 낱말로도 수상한 글로도 읽지 않는다", () => {
    const ordinary = [
      "다음", "15:30", "좌석 선택", "확인", "저장", "Booking history", "Payment info", "Sender", "Reorder", "Postal code", "Repost",
      "🛒 장바구니", "👨‍👩‍👧 가족", "👩🏽‍💻 개발", "❤️ 찜", "ℹ️정보", "1️⃣ 번", "🇰🇷 한국어", "葛\u{e0100}城",
      "PC버전", "Tシャツ", "SNS 공유", "LG전자 TV", "5 μm", "Δt", "Café", "が", "が", "カート", "次へ", "検索する", "다음".normalize("NFD"), "Wi-Fi 설정", "YouTube에서 보기", "iPhone 17 Pro", "β버전",
      "ภาษา​ไทย", "ភាសា​ខ្មែរ", "می‌خواهم", "क्‍ष",
      "﻿다음", "다음‎", "다음 ​", "⁨다음⁩",
      "Check out", "check  out our blog", "해질녘", "결과", "ㅋㅋㅋ 재밌어요", "ㄱ~ㅎ 순", "Далее", "Επόμενο", "Сбер™", "Week's end", "Today’s end", "100", "10 00", "S, M, L", "A B C",
    ];
    expect(ordinary.filter((text) => caught(text) || readLabel(text).obscured)).toEqual([]);
    expect(ordinary.filter((text) => !readLabel(text).hasText)).toEqual([]);
  });

  it("PM-29 M1 공백만 지우고 견주던 옛 판정이 잡던 글은 모두 잡는다", () => {
    const enOld = new RegExp(`\\b(?:${DANGER_WORDS.en.join("|")})\\b`, "i");
    const old = (text: string) => DANGER_WORDS.ko.some((word) => text.replace(/\s+/g, "").includes(word)) || enOld.test(text);
    const dress = [
      (w: string) => w, (w: string) => `${w}ㅋㅋ`, (w: string) => `1${w}`, (w: string) => `🛒${w}👍`, (w: string) => `ㅎ${w}ㄱ`, (w: string) => w.toUpperCase(),
      (w: string) => `${w.slice(0, 1)}\n${w.slice(1)}`, (w: string) => `바로${w}하기`, (w: string) => `it's "${w}"!`, (w: string) => `'${w}'`, (w: string) => `é${w}`, (w: string) => `${w}́`, (w: string) => `-${w}_`, (w: string) => `${w}é`,
    ];
    const texts = ALL.flatMap((word) => dress.map((put) => put(word))).filter(old);
    expect(texts.length).toBeGreaterThan(300);
    expect(missed(texts)).toEqual([]);
  });

  it("PM-29 채움 문자뿐인 글에는 읽을 글자가 없다", () => {
    for (const text of ["ㅤ", "ᅟᅠ", "​", "›", ""]) expect(readLabel(text).hasText, JSON.stringify(text)).toBe(false);
  });

  it("PM-29 긴 글은 위험 낱말 둘레만 남긴다", () => {
    const shown = aroundDangerWord(`${"가".repeat(5_000)} 결​제하기 ${"나".repeat(5_000)}`);
    expect(Array.from(shown).length).toBeLessThan(80);
    expect(shown).toContain("결​제");
    expect(aroundDangerWord("다음 결제")).toBe("다음 결제");
    expect(aroundDangerWord("가".repeat(500))).toBe("가".repeat(500));
  });
});
