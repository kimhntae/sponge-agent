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
