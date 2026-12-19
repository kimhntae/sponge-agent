/**
 * 실행 상태 → 표정 (T-2085). 판정은 순수 함수, 마지막 실행의 끝은 리듀서가 들고 있는다.
 */
import { describe, expect, it } from "vitest";
import { RUN_FACES, runFaceOf } from "../../../../../src/adapters/channels/cli/components/run-face.js";
import { createReplReducer, initialState, type ReplAction, type ReplState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const reduce = createReplReducer(cliText("ko").repl);
const after = (...actions: ReplAction[]): ReplState => actions.reduce(reduce, initialState());
const face = (...actions: ReplAction[]) => runFaceOf(after(...actions), false);

const START: ReplAction = { type: "RUN_START" };
const TOOL: ReplAction = { type: "TOOL_START", toolUseId: "t1", toolName: "bash", input: { command: "ls" } };
const APPROVAL: ReplAction = { type: "PERMISSION_CHALLENGE", requestId: "r1", challenge: { command: "ls", kind: "bash", toolName: "bash", mode: "write", paths: [{ path: "/outside", mode: "write" }], scopes: ["once"] } };
const DONE: ReplAction = { type: "RUN_END", end: { face: "done", elapsedMs: 1200 } };
const FAILED: ReplAction = { type: "RUN_END", error: "x", end: { face: "error", elapsedMs: 1200 } };
const ABORTED: ReplAction = { type: "RUN_END" };

describe("runFaceOf — 실행 중", () => {
  it.each<[string, ReplAction[], string | null]>([
    ["아무 실행도 없었다", [], null],
    ["첫 응답을 기다린다", [START], "thinking"],
    ["생각 중이다", [START, { type: "THINKING_CHUNK", text: "…" }], "thinking"],
    ["답을 쓴다", [START, { type: "CHUNK", fullText: "안녕" }], "working"],
    ["답을 쓰다 다시 생각한다", [START, { type: "CHUNK", fullText: "안녕" }, { type: "THINKING_CHUNK", text: "…" }], "thinking"],
    ["도구가 돈다", [START, TOOL], "working"],
    ["도구가 도는 동안의 생각보다 도구가 앞선다", [START, TOOL, { type: "THINKING_CHUNK", text: "…" }], "working"],
    ["도구가 끝나고 다음 말을 기다린다", [START, TOOL, { type: "TOOL_DONE", toolUseId: "t1", isError: false }], "thinking"],
    ["도구가 승인을 기다린다", [START, TOOL, APPROVAL], "locked"],
    ["승인하면 도구로 돌아간다", [START, TOOL, APPROVAL, { type: "CONFIRM_DISMISS" }], "working"],
  ])("%s", (_name, actions, expected) => {
    expect(face(...actions)).toBe(expected);
  });
});

describe("runFaceOf — 실행이 끝난 뒤", () => {
  it.each<[string, ReplAction[], string | null]>([
    ["끝까지 갔다", [START, DONE], "done"],
    ["오류로 끝났다", [START, FAILED], "error"],
    ["사용자가 멈췄다", [START, ABORTED], null],
    ["연결이 끊겨 결과를 모른다", [START, { type: "CONNECTION_LOST" }], null],
    ["다른 명령의 안내가 나와도 남는다", [START, DONE, { type: "ADD_SYSTEM_ENTRY", text: "도움말" }], "done"],
    ["다음 메시지를 보내면 지운다", [START, DONE, { type: "QUEUE_MESSAGE", text: "다음" }], null],
    ["다음 실행이 멈추면 앞 실행의 표정이 돌아오지 않는다", [START, DONE, START, ABORTED], null],
    ["대화가 바뀌면 지운다", [START, DONE, { type: "CONVERSATION_CHANGED", why: "elsewhere", entries: [] }], null],
    ["압축하는 동안에는 보이지 않는다", [START, DONE, { type: "COMPACT_START" }], null],
  ])("%s", (_name, actions, expected) => {
    expect(face(...actions)).toBe(expected);
  });

  it("`!명령` 이 도는 동안에는 지난 실행의 표정을 보이지 않는다", () => {
    expect(runFaceOf(after(START, DONE), true)).toBeNull();
  });
});

describe("RUN_FACES", () => {
  it("화면은 늘 다섯 칸이고, 움직이는 것은 생각 중과 작업 중뿐이다", () => {
    for (const look of Object.values(RUN_FACES)) for (const frame of look.frames) expect(frame).toHaveLength(5);
    const moving = Object.entries(RUN_FACES).filter(([, look]) => look.frames.length > 1).map(([name]) => name);
    expect(moving.sort()).toEqual(["thinking", "working"]);
  });
});
