/** T-2398 — 받은 파일을 저장할 이름: 보낸 이름은 바깥 입력이다. */
import { describe, expect, it } from "vitest";
import { numberedFileName, receivedFileName } from "../../../src/core/sessions/received-file-name.js";

const PDF = "application/pdf";
const clean = (name: string | undefined, type = PDF) => receivedFileName(name, type);
const bytes = (text: string) => Buffer.byteLength(text);
const LONG_KO = `${"가".repeat(300)}.pdf`;
const LONG_EMOJI = `${"👩‍💻".repeat(100)}.png`;
const LONG_EXTENSION = `a.${"x".repeat(300)}`;

describe("받은 파일의 이름 (T-2398)", () => {
  it.each(["report.pdf", "12월 정산.xlsx"])("N1 %s 는 그대로", (name) => {
    expect(clean(name)).toBe(name);
  });

  it("N2 구분자는 밑줄이 된다", () => {
    expect(clean("2026/12 정산.pdf")).toBe("2026_12 정산.pdf");
    expect(clean("a\\b.txt")).toBe("a_b.txt");
  });

  it("N3 폴더를 거슬러 오르는 이름은 남지 않는다", () => {
    for (const name of ["../../etc/passwd", "..", ".", "/", "a..b.txt", "..\\..\\x"]) {
      const result = clean(name);
      expect(result).not.toMatch(/[/\\]|\.\.|^\.|^$/);
    }
    expect(clean("a..b.txt")).toBe("a.b.txt");
  });

  it("N4 숨김 파일과 끝의 점·공백", () => {
    expect([".env", "  .. .ssh", "report.pdf. "].map((name) => clean(name))).toEqual(["env", "ssh", "report.pdf"]);
  });

  it("N5 보이지 않는 글자는 빠지고 이모지와 글자를 잇는 것은 남는다", () => {
    expect(clean("a\0b\nc\td\u202Ee\u200Bf\u2028g.pdf")).toBe("abcdefg.pdf");
    expect(clean("👩‍💻.png")).toBe("👩‍💻.png");
    expect(clean("می\u200cخواهم.txt")).toBe("می\u200cخواهم.txt");
  });

  it("N6 나뉘어 온 한글은 합쳐진다", () => {
    expect(clean("정산.pdf".normalize("NFD"))).toBe("정산.pdf".normalize("NFC"));
  });

  it("N7 200바이트를 넘지 않고 확장자와 글자가 온전하다", () => {
    for (const name of [LONG_KO, LONG_EMOJI, LONG_EXTENSION]) {
      const result = clean(name);
      expect(bytes(result)).toBeLessThanOrEqual(200);
      expect(result).not.toContain("\uFFFD");
      expect(Buffer.from(result).toString()).toBe(result);
    }
    expect(clean(LONG_KO)).toMatch(/^가+\.pdf$/);
    expect(clean(LONG_EMOJI)).toMatch(/\.png$/);
  });

  it("N8 이름이 남지 않으면 종류로 짓는다", () => {
    for (const name of [undefined, "", "...", "\0\n\u200d"]) {
      expect(clean(name)).toBe("file.pdf");
      expect(clean(name, "application/x-unknown")).toBe("file");
    }
  });

  it("N9 번호는 확장자 앞에 붙고 길이를 지킨다", () => {
    expect(numberedFileName("report.pdf", 2)).toBe("report-2.pdf");
    expect(numberedFileName("README", 3)).toBe("README-3");
    const long = `${"a".repeat(196)}.pdf`;
    expect(bytes(long)).toBe(200);
    expect(numberedFileName(long, 2)).toMatch(/a-2\.pdf$/);
    expect(bytes(numberedFileName(long, 2))).toBeLessThanOrEqual(200);
  });

  it("N10 다시 걸러도 바뀌지 않는다", () => {
    for (const name of ["12월 정산.xlsx", "2026/12 정산.pdf", "../../etc/passwd", "a..b.txt", "  .. .ssh", LONG_KO, LONG_EMOJI, LONG_EXTENSION, undefined]) {
      const once = clean(name);
      expect(receivedFileName(once, "")).toBe(once);
    }
  });
});
