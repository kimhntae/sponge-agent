/**
 * T-1282 — failover 로 새 시도가 시작되면(ATTEMPT_RESTART) 라이브 답·thinking 을 비운다. 다음 CHUNK 는 RunView 가 비운
 * 버퍼에서 새로 센 fullText 다.
 * T-1350 — 앞 시도가 확정한 글 항목도 지우고(기록에 없다), 실행된 도구 항목은 "앞 시도" 표지를 달아 남긴다.
 * 알림·앞 run 의 항목은 그대로다. 확정 항목을 바꿨을 때만 `screenRewrites` 가 오른다(화면 다시 그리기).
 */
import { describe, it, expect } from "vitest";
import {
  createReplReducer,
  initialState,
  type ReplAction,
  type ReplState,
} from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { selectSettledEntries } from "../../../../../src/adapters/channels/cli/components/settled-entries.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const text = cliText("ko").repl;
const replReducer = createReplReducer(text);

function run(actions: ReplAction[], from: ReplState = initialState()): ReplState {
  return actions.reduce((state, action) => replReducer(state, action), from);
}

const assistantTexts = (state: ReplState): string[] =>
  state.entries.flatMap((e) => (e.type === "assistant" ? [e.text] : []));

describe("repl-reducer ATTEMPT_RESTART (T-1282)", () => {
  it("T-1282 라이브 영역(글·settled 길이·thinking)을 비운다 — 확정 글이 없으면 entries 는 그대로", () => {
    const before = run([
      { type: "RUN_START" },
      { type: "SYSTEM_MESSAGE", text: "m1 실패 → 다음 후보로" },
      { type: "CHUNK", fullText: "stale tail" },
      { type: "THINKING_CHUNK", text: "old thinking" },
    ]);
    expect(before.currentAssistantText).not.toBe("");
    const after = replReducer(before, { type: "ATTEMPT_RESTART" });
    expect(after.currentAssistantText).toBe("");
    expect(after.settledAssistantLength).toBe(0);
    expect(after.thinkingText).toBeNull();
    expect(after.entries).toEqual(before.entries);
    expect(after.isRunning).toBe(true);
  });

  it("T-1282 ATTEMPT_RESTART 뒤 CHUNK 는 새 fullText 전체를 보인다(도구 settle 이 있던 run 포함)", () => {
    const state = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "A" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
      { type: "CHUNK", fullText: "AB" },
      { type: "ATTEMPT_RESTART" },
      { type: "CHUNK", fullText: "C" },
    ]);
    expect(state.currentAssistantText).toBe("C");
    // T-1350: the earlier attempt's settled "A" is gone too.
    expect(assistantTexts(state)).toEqual([]);
  });

  it("T-1282 run 이 끝나면 확정되는 답은 새 시도 글뿐이다", () => {
    const state = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "stale answer" },
      { type: "ATTEMPT_RESTART" },
      { type: "CHUNK", fullText: "fresh answer" },
      { type: "RUN_END" },
    ]);
    expect(assistantTexts(state)).toEqual(["fresh answer"]);
  });
});

describe("repl-reducer ATTEMPT_RESTART — 앞 시도의 확정 줄 (T-1350)", () => {
  /** An earlier run that ran a tool and answered, then this run's user line. */
  function withEarlierRun(): ReplState {
    const queued = { ...initialState(), queuedMessages: ["첫 질문", "둘째 질문"] };
    return run(
      [
        { type: "RUN_START" },
        { type: "CHUNK", fullText: "앞 run 글" },
        { type: "TOOL_START", toolUseId: "old", toolName: "read_file" },
        { type: "TOOL_DONE", toolUseId: "old", isError: false, output: "x" },
        { type: "SYSTEM_MESSAGE", text: "앞 run 알림" },
        { type: "CHUNK", fullText: "앞 run 글 끝" },
        { type: "RUN_END" },
        { type: "RUN_START" },
      ],
      queued,
    );
  }

  it("T-1350 FR8 지우는 것은 이 run 의 assistant 항목뿐 — 앞 run 항목·이 run 의 user 줄·알림은 그대로", () => {
    const start = withEarlierRun();
    const before = run(
      [
        { type: "CHUNK", fullText: "앞 시도 문단" },
        { type: "TOOL_START", toolUseId: "t1", toolName: "bash", input: { command: "sleep 20" } },
        { type: "TOOL_DONE", toolUseId: "t1", isError: true, output: "killed" },
        { type: "SYSTEM_MESSAGE", text: "m1 실패 → 다음 후보로" },
      ],
      start,
    );
    const after = replReducer(before, { type: "ATTEMPT_RESTART" });
    const kept = start.entries;
    expect(after.entries.slice(0, kept.length)).toEqual(kept);
    for (let i = 0; i < kept.length; i += 1) expect(after.entries[i]).toBe(kept[i]);
    expect(kept.at(-1)).toMatchObject({ type: "user", text: "둘째 질문" });
    const ofRun = after.entries.slice(kept.length);
    expect(ofRun.map((e) => e.type)).toEqual(["tool", "system"]);
    expect(ofRun[0]).toMatchObject({ type: "tool", toolUseId: "t1", status: "error", output: "killed", earlierAttempt: true });
    expect(ofRun[1]).toMatchObject({ type: "system", text: "m1 실패 → 다음 후보로" });
    // The earlier run's tool carries no mark.
    expect(after.entries.find((e) => e.type === "tool" && e.toolUseId === "old")).not.toHaveProperty("earlierAttempt");
  });

  it("T-1350 FR9 아직 running 인 앞 시도 도구는 error·표지·시도 끝 문구로 닫히고, 뒤 항목이 확정으로 나간다", () => {
    const state = run([
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash", input: { command: "sleep 20" } },
      { type: "SYSTEM_MESSAGE", text: "m1 실패 → 다음 후보로" },
      { type: "ATTEMPT_RESTART" },
      { type: "TOOL_START", toolUseId: "t2", toolName: "read_file" },
      { type: "TOOL_DONE", toolUseId: "t2", isError: false, output: "ok" },
    ]);
    const t1 = state.entries.find((e) => e.type === "tool" && e.toolUseId === "t1");
    expect(t1).toMatchObject({ status: "error", earlierAttempt: true, output: text.toolResultAttemptEnded });
    expect(state.activeTools.has("t1")).toBe(false);
    expect(selectSettledEntries(state.entries)).toHaveLength(state.entries.length);
    expect(state.entries.find((e) => e.type === "tool" && e.toolUseId === "t2")).not.toHaveProperty("earlierAttempt");
  });

  it("T-1350 FR10 1시도 글이 도구 앞에 확정돼도, run 끝에 남는 답은 2시도 글 하나뿐", () => {
    const state = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "1시도 글" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
      { type: "TOOL_DONE", toolUseId: "t1", isError: true, output: "" },
      { type: "ATTEMPT_RESTART" },
      { type: "CHUNK", fullText: "B 2시도 답 전체" },
      { type: "RUN_END" },
    ]);
    expect(assistantTexts(state)).toEqual(["B 2시도 답 전체"]);
    expect(JSON.stringify(state.entries)).not.toContain("1시도 글");
  });

  it("T-1350 FR13 확정 항목을 바꾸지 않는 ATTEMPT_RESTART 는 screenRewrites 를 두고, 바꾸면 정확히 1 올린다", () => {
    const untouched = run([{ type: "RUN_START" }, { type: "CHUNK", fullText: "흐르는 중" }]);
    expect(replReducer(untouched, { type: "ATTEMPT_RESTART" }).screenRewrites).toBe(untouched.screenRewrites);

    const settled = run([
      { type: "RUN_START" },
      { type: "CHUNK", fullText: "확정될 글" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
    ]);
    const once = replReducer(settled, { type: "ATTEMPT_RESTART" });
    expect(once.screenRewrites).toBe(settled.screenRewrites + 1);
    // A second failover finds the tool already marked and nothing left to drop.
    expect(replReducer(once, { type: "ATTEMPT_RESTART" }).screenRewrites).toBe(once.screenRewrites);
  });
});
