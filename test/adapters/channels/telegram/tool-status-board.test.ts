import { describe, it, expect } from "vitest";
import { ToolStatusBoard } from "../../../../src/adapters/channels/telegram/tool-status-board.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

const KO = telegramText("ko").toolBoard;
const EN = telegramText("en").toolBoard;
const HANGUL = /[가-힣]/;

describe("ToolStatusBoard", () => {
  it("실행 중은 ⚙, 끝난 것은 ✓ — 호출 순서대로", () => {
    const board = new ToolStatusBoard(KO);
    board.start("1", "web_search");
    board.start("2", "bash");
    board.finish("1");
    expect(board.render()).toBe("✓ web_search\n⚙ bash 실행 중…");
  });

  it("같은 id의 중복 시작·종료는 상태를 바꾸지 않는다", () => {
    const board = new ToolStatusBoard(KO);
    expect(board.start("1", "a")).toBe(true);
    expect(board.start("1", "a")).toBe(false);
    expect(board.finish("1")).toBe(true);
    expect(board.finish("1")).toBe(false);
    expect(board.finish("x")).toBe(false);
  });

  it("라벨은 사용 순서·중복 제거로 요약한다", () => {
    const board = new ToolStatusBoard(KO);
    board.start("1", "a");
    board.start("2", "b");
    board.start("3", "a");
    expect(board.labels()).toEqual(["a", "b"]);
    expect(board.summary()).toBe("a, b");
  });

  it("호출이 많으면 최근 10개만 보이고 앞선 것은 개수로 접는다", () => {
    const board = new ToolStatusBoard(KO);
    for (let i = 0; i < 13; i += 1) board.start(String(i), `t${i}`);
    const lines = board.render().split("\n");
    expect(lines[0]).toBe("… 앞선 도구 3개");
    expect(lines).toHaveLength(11);
    expect(lines.at(-1)).toBe("⚙ t12 실행 중…");
  });

  it("요약 라벨이 10개를 넘으면 나머지는 개수로 접는다", () => {
    const board = new ToolStatusBoard(KO);
    for (let i = 0; i < 12; i += 1) board.start(String(i), `t${i}`);
    expect(board.summary()).toMatch(/, t9 외 2개$/);
  });

  it("비어 있으면 isEmpty", () => {
    expect(new ToolStatusBoard(KO).isEmpty).toBe(true);
  });
});

describe("ToolStatusBoard — 영어 문구", () => {
  it("B2 진행 중·완료 표시가 영어이고 기호는 한국어와 같다", () => {
    const board = new ToolStatusBoard(EN);
    board.start("1", "web_search");
    board.start("2", "bash");
    board.finish("1");
    const text = board.render();
    expect(text).toBe("✓ web_search\n⚙ bash running…");
    expect(HANGUL.test(text)).toBe(false);
  });

  it("B2 접힌 개수 줄이 영어다 — 하나일 때는 단수", () => {
    const many = new ToolStatusBoard(EN);
    for (let i = 0; i < 13; i += 1) many.start(String(i), `t${i}`);
    expect(many.render().split("\n")[0]).toBe("… 3 earlier tools");

    const one = new ToolStatusBoard(EN);
    for (let i = 0; i < 11; i += 1) one.start(String(i), `t${i}`);
    expect(one.render().split("\n")[0]).toBe("… 1 earlier tool");
  });

  it("B2 요약 라벨이 10개를 넘으면 영어로 접는다", () => {
    const board = new ToolStatusBoard(EN);
    for (let i = 0; i < 12; i += 1) board.start(String(i), `t${i}`);
    const summary = board.summary();
    expect(summary).toMatch(/, t9 and 2 more$/);
    expect(HANGUL.test(summary)).toBe(false);
  });

  it("B3 문구 없이는 만들 수 없다", () => {
    // @ts-expect-error the board has no default language
    expect(() => new ToolStatusBoard()).not.toThrow();
  });
});

describe("ToolStatusBoard — 시도 경계 (T-1356)", () => {
  function boardWithEarlierAttempt(text = KO) {
    const board = new ToolStatusBoard(text);
    board.start("a", "read");
    board.finish("a");
    board.start("b", "bash");
    board.endAttempt();
    board.start("c", "grep");
    return board;
  }

  it("T-1356 B1 앞 시도 줄은 ✓ 와 '앞 시도에서 실행됨' — 미완료였던 도구도 닫힌다", () => {
    const lines = boardWithEarlierAttempt().render().split("\n");
    expect(lines).toEqual([
      "✓ read · 앞 시도에서 실행됨",
      "✓ bash · 앞 시도에서 실행됨",
      "⚙ grep 실행 중…",
    ]);
  });

  it("T-1356 B2 요약·라벨에 앞 시도 도구가 들어간다", () => {
    const board = boardWithEarlierAttempt();
    board.finish("c");
    expect(board.labels()).toEqual(["read", "bash", "grep"]);
    expect(board.summary()).toBe("read, bash, grep");
  });

  it("T-1356 B3 앞 시도 도구에 늦게 온 종료는 줄을 바꾸지 않는다", () => {
    const board = boardWithEarlierAttempt();
    const before = board.render();
    expect(board.finish("b")).toBe(false);
    expect(board.render()).toBe(before);
  });

  it("T-1356 B4 영어 문구", () => {
    const text = boardWithEarlierAttempt(EN).render();
    expect(text.split("\n")[0]).toBe("✓ read · ran in an earlier attempt");
    expect(HANGUL.test(text)).toBe(false);
  });

  it("T-1356 B5 앞 시도와 새 시도를 합쳐 10개를 넘으면 접는다", () => {
    const board = new ToolStatusBoard(KO);
    for (let i = 0; i < 6; i += 1) board.start(`p${i}`, `old${i}`);
    board.endAttempt();
    for (let i = 0; i < 7; i += 1) board.start(`n${i}`, `new${i}`);
    const lines = board.render().split("\n");
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe("… 앞선 도구 3개");
    expect(lines.slice(1, 4)).toEqual(["old3", "old4", "old5"].map((l) => `✓ ${l} · 앞 시도에서 실행됨`));
  });

  it("T-1356 B6 바뀐 것이 없으면 endAttempt 는 false", () => {
    const empty = new ToolStatusBoard(KO);
    expect(empty.endAttempt()).toBe(false);
    const board = boardWithEarlierAttempt();
    board.finish("c");
    expect(board.endAttempt()).toBe(true);
    expect(board.endAttempt()).toBe(false);
  });
});
