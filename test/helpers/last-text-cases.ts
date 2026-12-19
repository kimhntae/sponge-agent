/** 두 실행기(공용 루프·claudecode)가 같은 턴 목록에 같은 글과 같은 마지막 글 자리를 돌려주는지 함께 보는 표 (T-2002 E1). */
export const LAST_TEXT_CASES: ReadonlyArray<{ turns: readonly string[]; assistantText: string; lastTextStart: number | undefined }> = [
  { turns: ["A", "B"], assistantText: "A\n\nB", lastTextStart: 3 },
  { turns: ["A"], assistantText: "A", lastTextStart: undefined },
  { turns: ["", "A"], assistantText: "A", lastTextStart: undefined },
  { turns: ["A", "", "B"], assistantText: "A\n\nB", lastTextStart: 3 },
  { turns: ["A", "B", ""], assistantText: "A\n\nB", lastTextStart: 3 },
  { turns: ["A", "A"], assistantText: "A\n\nA", lastTextStart: 3 },
  { turns: ["A", "B", "C"], assistantText: "A\n\nB\n\nC", lastTextStart: 6 },
];
