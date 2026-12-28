import { describe, it, expect } from "vitest";
import { Cursor } from "../../../../../src/adapters/channels/cli/input/cursor.js";

describe("Cursor — construction & clamping", () => {
  it("empty() is empty buffer at pos 0", () => {
    const c = Cursor.empty();
    expect(c.text).toBe("");
    expect(c.pos).toBe(0);
  });

  it("from() defaults cursor to end", () => {
    const c = Cursor.from("hello");
    expect(c.pos).toBe(5);
  });

  it("clamps pos below 0 and above length", () => {
    expect(new Cursor("abc", -5).pos).toBe(0);
    expect(new Cursor("abc", 99).pos).toBe(3);
  });
});

describe("Cursor — movement", () => {
  it("left/right move by one, clamped at ends", () => {
    const c = Cursor.from("abc", 1);
    expect(c.left().pos).toBe(0);
    expect(c.left().left().pos).toBe(0); // clamp
    expect(c.right().pos).toBe(2);
  });

  it("home/end jump to bounds", () => {
    const c = Cursor.from("hello", 2);
    expect(c.home().pos).toBe(0);
    expect(c.end().pos).toBe(5);
  });

  it("wordLeft skips whitespace then word", () => {
    // "foo bar|" -> wordLeft lands at start of "bar"
    const c = Cursor.from("foo bar");
    expect(c.wordLeft().pos).toBe(4);
    // again -> start of "foo"
    expect(c.wordLeft().wordLeft().pos).toBe(0);
  });

  it("wordRight skips whitespace then word", () => {
    const c = Cursor.from("foo bar", 0);
    expect(c.wordRight().pos).toBe(3); // end of "foo"
    expect(c.wordRight().wordRight().pos).toBe(7); // end of "bar"
  });
});

describe("Cursor — editing", () => {
  it("insert at middle, cursor advances", () => {
    const c = Cursor.from("ac", 1);
    const r = c.insert("b");
    expect(r.text).toBe("abc");
    expect(r.pos).toBe(2);
  });

  it.each([
    ["C1 `\\r`", Cursor.empty(), "aa\rbb\rcc", "aa\nbb\ncc", 8],
    ["C2 `\\r\\n` 은 하나", Cursor.from("XY", 1), "a\r\nb", "Xa\nbY", 4],
    ["C3 `\\n` 은 그대로", Cursor.empty(), "a\nb", "a\nb", 3],
    ["C4 섞여도 빈 줄 수가 남는다", Cursor.empty(), "a\r\r\nb\n\rc", "a\n\nb\n\nc", 7],
  ])("insert 는 터미널의 줄바꿈을 `\\n` 으로 맞춘다 — %s (T-2185)", (_name, at, pasted, text, pos) => {
    const r = at.insert(pasted);
    expect(r.text).toBe(text);
    expect(r.pos).toBe(pos);
    expect(r.lines.lines).toEqual(text.split("\n"));
  });

  it("deleteLeft removes char before cursor, no-op at start", () => {
    expect(Cursor.from("abc", 2).deleteLeft().text).toBe("ac");
    expect(Cursor.from("abc", 0).deleteLeft().text).toBe("abc");
  });

  it("killToEnd / killToStart", () => {
    expect(Cursor.from("hello world", 5).killToEnd().text).toBe("hello");
    const r = Cursor.from("hello world", 6).killToStart();
    expect(r.text).toBe("world");
    expect(r.pos).toBe(0);
  });

  it("killWord deletes the word to the left", () => {
    const r = Cursor.from("foo bar", 7).killWord();
    expect(r.text).toBe("foo ");
    expect(r.pos).toBe(4);
  });
});

describe("Cursor — immutability & rendering", () => {
  it("does not mutate the source instance", () => {
    const c = Cursor.from("abc", 1);
    c.insert("X");
    c.deleteLeft();
    c.right();
    expect(c.text).toBe("abc");
    expect(c.pos).toBe(1);
  });

  it("before/after split at cursor", () => {
    const c = Cursor.from("abcdef", 3);
    expect(c.before).toBe("abc");
    expect(c.after).toBe("def");
  });
});

describe("Cursor — lines (multi-line row/column)", () => {
  it("single-line text is one row with the cursor column", () => {
    const c = Cursor.from("hello", 3);
    expect(c.lines).toEqual({ lines: ["hello"], lineIndex: 0, column: 3 });
  });

  it("cursor right after an inserted newline lands at column 0 of the new row", () => {
    const c = Cursor.from("line1").insert("\n");
    expect(c.lines).toEqual({ lines: ["line1", ""], lineIndex: 1, column: 0 });
  });

  it("cursor mid-way through a later row resolves to that row's column", () => {
    // "line1\nz|" — cursor after "z" on row 1
    const c = Cursor.from("line1\nz", 7);
    expect(c.lines).toEqual({ lines: ["line1", "z"], lineIndex: 1, column: 1 });
  });

  it("cursor exactly at a newline boundary stays on the earlier row's end", () => {
    // "ab|\ncd" — cursor right before the newline is the end of row 0, not the start of row 1
    const c = Cursor.from("ab\ncd", 2);
    expect(c.lines).toEqual({ lines: ["ab", "cd"], lineIndex: 0, column: 2 });
  });

  it("three rows resolves the middle row correctly", () => {
    const c = Cursor.from("aa\nbb\ncc", 5); // right after "bb"
    expect(c.lines).toEqual({ lines: ["aa", "bb", "cc"], lineIndex: 1, column: 2 });
  });
});

describe("Cursor — CJK (Hangul, BMP single code unit)", () => {
  it("moves and deletes by one syllable without splitting", () => {
    const c = Cursor.from("한글", 2);
    expect(c.left().pos).toBe(1);
    expect(c.left().after).toBe("글");
    expect(c.deleteLeft().text).toBe("한");
  });
});

// Characters as the reader sees them, written out by hand: the boundaries the cursor may stand on are the sums
// of their lengths (the test does not ask the segmenter the implementation uses).
const CHARACTERS = [
  "a",
  "👍",
  "e\u0301",
  "🇰🇷",
  "👨\u200D👩\u200D👧",
  "⚠\uFE0F",
  "\u1112\u1161\u11AB",
  "한",
  "👍🏽",
  "\n",
  "b",
] as const;

function sample(parts: readonly string[]): { text: string; boundaries: number[] } {
  const boundaries = [0];
  for (const part of parts) boundaries.push(boundaries[boundaries.length - 1]! + part.length);
  return { text: parts.join(""), boundaries };
}

describe("Cursor — 글자 묶음 단위 (T-2380)", () => {
  const { text, boundaries } = sample(CHARACTERS);

  it("left·right 는 묶음 경계에만 선다", () => {
    const leftward = [text.length];
    for (let c = Cursor.from(text); c.pos > 0; c = c.left()) leftward.push(c.left().pos);
    expect(leftward).toEqual([...boundaries].reverse());

    const rightward = [0];
    for (let c = Cursor.from(text, 0); c.pos < text.length; c = c.right()) rightward.push(c.right().pos);
    expect(rightward).toEqual(boundaries);

    expect(Cursor.from(text, 0).left().pos).toBe(0);
    expect(Cursor.from(text).right().pos).toBe(text.length);
  });

  it("deleteLeft 는 묶음 하나를 통째로 지운다", () => {
    let c = Cursor.from(text);
    for (let count = CHARACTERS.length - 1; count >= 0; count--) {
      c = c.deleteLeft();
      expect(c.text).toBe(CHARACTERS.slice(0, count).join(""));
      expect(c.pos).toBe(c.text.length);
    }
  });

  it("밖에서 준 pos 가 묶음 가운데면 그 묶음의 끝에 선다", () => {
    for (let i = 0; i <= text.length; i++) {
      expect(new Cursor(text, i).pos).toBe(boundaries.find((b) => b >= i));
    }
    expect(new Cursor("a👍b", 2).pos).toBe(3);
  });

  it("killToEnd·killToStart·before·after 는 묶음을 가르지 않는다", () => {
    boundaries.forEach((pos, i) => {
      const head = CHARACTERS.slice(0, i).join("");
      const tail = CHARACTERS.slice(i).join("");
      const c = Cursor.from(text, pos);
      expect([c.before, c.after]).toEqual([head, tail]);
      expect(c.killToEnd().text).toBe(head);
      expect(c.killToStart().text).toBe(tail);
    });
  });

  it("한글·한자의 row/column 은 그대로다", () => {
    const places = [0, 1, 2, 3, 4, 5].map((pos) => Cursor.from("한글\n漢字", pos).lines);
    expect(places.map((p) => p.lines)).toEqual(places.map(() => ["한글", "漢字"]));
    expect(places.map((p) => [p.lineIndex, p.column])).toEqual([[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2]]);
  });

  it("풀어 쓴 한글(NFD)은 음절 단위로 지나고, column 은 code unit offset 이다", () => {
    const nfd = "\u1112\u1161\u11AB\u1100\u1173\u11AF";
    expect(Cursor.from(nfd).left().pos).toBe(3);
    expect(Cursor.from(nfd).left().left().pos).toBe(0);
    expect(Cursor.from("a👍b", 3).lines.column).toBe(3);
  });

  it.each([
    ["한글 자모", ["\u1112", "\u1161", "\u11AB"]],
    ["ZWJ 묶음", ["👨", "\u200D", "👩"]],
    ["국기", ["🇰", "🇷"]],
  ])("조각이 따로 들어와도 하나로 지워진다 — %s", (_name, pieces) => {
    let c = Cursor.empty();
    for (const piece of pieces) {
      c = c.insert(piece);
      expect(c.pos).toBe(c.text.length);
    }
    expect(c.deleteLeft().text).toBe("");
  });

  it("삽입·삭제로 뒤나 양옆과 합쳐지면 합쳐진 묶음의 끝에 선다", () => {
    expect(Cursor.from("🇷", 0).insert("🇰").pos).toBe(4);
    expect(Cursor.from("👨👩", 2).insert("\u200D").pos).toBe(5);
    const joined = Cursor.from("🇰x🇷", 3).deleteLeft();
    expect([joined.text, joined.pos]).toEqual(["🇰🇷", 4]);
  });

  it("공백에 결합 문자가 붙어도 wordLeft·Ctrl+W 가 제자리에 멈추지 않는다", () => {
    expect(Cursor.from("foo \u0301").wordLeft().pos).toBe(3);
    const killed = Cursor.from("foo \u0301").killWord();
    expect([killed.text, killed.pos]).toEqual(["foo", 3]);
    expect(Cursor.from("foo \u0301bar").wordLeft().pos).toBe(3);
  });

  it("단어 이동·Ctrl+W 는 모든 경계에서 나아가고 경계에 선다", () => {
    const spaced = sample([...CHARACTERS, " ", "👨\u200D👩", " \u0301", "c", " ", "🇰🇷"]);
    for (const pos of spaced.boundaries) {
      const c = Cursor.from(spaced.text, pos);
      const back = c.wordLeft().pos;
      const forward = c.wordRight().pos;
      expect(spaced.boundaries).toContain(back);
      expect(spaced.boundaries).toContain(forward);
      if (pos > 0) {
        expect(back).toBeLessThan(pos);
        expect(c.killWord().text.length).toBeLessThan(spaced.text.length);
      }
      if (pos < spaced.text.length) expect(forward).toBeGreaterThan(pos);
    }
  });
});
