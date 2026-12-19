import { describe, it, expect } from "vitest";
import { turnWithProjectContext } from "../../../../src/adapters/providers/_common/project-context-turn.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";

// T-1366 — API 프로바이더는 variable 을 system 이 아니라 이번 사용자 메시지 앞에 싣는다.
describe("turnWithProjectContext (T-1366)", () => {
  const note = MODEL_COPY.results.apiProviders.projectContextNote;

  it("U1 <project_context> · 안내문 · variable 순서로 감싸고, 원래 턴이 맨 끝에 그대로 온다", () => {
    const out = turnWithProjectContext("이번 질문", "<project_todo>\n- [ ] ship\n</project_todo>");
    expect(out).toBe(
      `<project_context>\n${note}\n\n<project_todo>\n- [ ] ship\n</project_todo>\n</project_context>\n\n이번 질문`,
    );
    expect(out.endsWith("이번 질문")).toBe(true);
  });

  it("U1 안내문은 API 용 — claudecode 의 'Human' 표지를 말하지 않는다", () => {
    expect(note).not.toMatch(/Human/);
    expect(note).not.toBe(MODEL_COPY.results.claudecode.projectContextNote);
  });

  it("U2 variable 이 없거나 빈 문자열이면 턴을 그대로 돌려준다", () => {
    expect(turnWithProjectContext("hello", undefined)).toBe("hello");
    expect(turnWithProjectContext("hello", "")).toBe("hello");
  });

  it("U3 공백뿐인 variable 은 없는 것으로 본다 — 빈 블록을 보내지 않는다", () => {
    expect(turnWithProjectContext("hello", "  \n\t ")).toBe("hello");
  });

  it("U3 variable 앞뒤 공백은 잘라 싣는다", () => {
    expect(turnWithProjectContext("hello", "\n  todo  \n")).toBe(`<project_context>\n${note}\n\ntodo\n</project_context>\n\nhello`);
  });

  it("U4 같은 입력이면 바이트까지 같은 결과", () => {
    expect(turnWithProjectContext("t", "v")).toBe(turnWithProjectContext("t", "v"));
  });
});
