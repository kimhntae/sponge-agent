/**
 * 화면 확정 인쇄 목록(`<Static>` items)은 뒤에만 자라야 한다.
 *
 * 2026-09-28 F-13 — `cron_create`가 도는 동안 사전 점검 경고가 붙자, 도구가 끝난 뒤 도구 줄이 경고
 * **앞에** 끼어들어 배열이 밀렸다. Ink `<Static>`은 인쇄한 개수 뒤만 그리므로 경고가 두 번 인쇄되고
 * 도구 결과 줄은 사라졌다. 실제 reducer 동작 순서로 "매 단계의 목록이 다음 단계 목록의 접두"를 고정한다.
 */
import { describe, it, expect } from "vitest";
import { createReplReducer, initialState, type ReplAction } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import { selectSettledEntries } from "../../../../../src/adapters/channels/cli/components/settled-entries.js";

const replReducer = createReplReducer(cliText("ko").repl);

function replay(actions: ReplAction[]) {
  let state = initialState();
  const snapshots = [selectSettledEntries(state.entries).map((e) => e.id)];
  for (const action of actions) {
    state = replReducer(state, action);
    snapshots.push(selectSettledEntries(state.entries).map((e) => e.id));
  }
  return { state, snapshots };
}

function expectAppendOnly(snapshots: string[][]) {
  for (let i = 1; i < snapshots.length; i++) {
    const prev = snapshots[i - 1]!;
    expect(snapshots[i]!.slice(0, prev.length)).toEqual(prev);
  }
}

describe("selectSettledEntries — <Static> 목록은 append-only", () => {
  it("F-13 도구가 도는 중에 붙은 경고는 도구 뒤에 한 번만 확정된다", () => {
    const { state, snapshots } = replay([
      { type: "ADD_USER_ENTRY", text: "예약해줘" },
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "cron_create" },
      { type: "SYSTEM_MESSAGE", text: "⚠️ 사전 점검", severity: "warning" },
      { type: "TOOL_DONE", toolUseId: "t1", isError: false, output: "✅ 예약됨" },
      { type: "CHUNK", fullText: "예약됐어요" },
      { type: "RUN_END" },
    ]);
    expectAppendOnly(snapshots);
    const settled = selectSettledEntries(state.entries);
    expect(settled.map((e) => e.type)).toEqual(["user", "tool", "system", "assistant"]);
    // 경고가 도구보다 먼저 확정되지 않는다 — 도구가 도는 동안의 목록에는 사용자 줄만 있다.
    expect(snapshots[4]).toHaveLength(1);
  });

  it("결과를 못 받은 채 run이 끝난 도구는 닫히고, 그 뒤 항목도 확정된다", () => {
    const { state, snapshots } = replay([
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "read_file" },
      { type: "SYSTEM_MESSAGE", text: "알림" },
      { type: "RUN_END", error: "aborted" },
      { type: "ADD_USER_ENTRY", text: "다음 질문" },
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t2", toolName: "read_file" },
      { type: "TOOL_DONE", toolUseId: "t2", isError: false },
      { type: "RUN_END" },
    ]);
    expectAppendOnly(snapshots);
    const settled = selectSettledEntries(state.entries);
    const stale = settled.find((e) => e.type === "tool" && e.toolUseId === "t1");
    expect(stale).toMatchObject({ status: "error" });
    expect(settled.some((e) => e.type === "user" && e.text === "다음 질문")).toBe(true);
    expect(settled).toHaveLength(state.entries.length);
  });
});

// 2026-09-28 TC-CRON-02 — 같은 경고가 도구 블록(회색)과 알림(빨강)으로 두 번 보였다.
// 2026-10-13 — 두 문장이 다른 언어가 되면서 글자 대조가 깨졌다. 무엇이 중복인지는 알림이 직접 싣는다(`toolResultText`).
describe("selectSettledEntries — 연결 끊김 (T-188)", () => {
  it("CL-16 도구가 도는 중에 끊기면 그 뒤 안내가 멈춰 있다가, 턴을 닫으면 끊김 안내까지 전부 확정된다", () => {
    const { state, snapshots } = replay([
      { type: "ADD_USER_ENTRY", text: "sleep 40" },
      { type: "RUN_START" },
      { type: "TOOL_START", toolUseId: "t1", toolName: "bash" },
      { type: "CONNECTION_LOST" },
      { type: "SYSTEM_MESSAGE", text: "LOST", severity: "warning" },
    ]);
    expectAppendOnly(snapshots);
    const settled = selectSettledEntries(state.entries);
    expect(settled).toHaveLength(state.entries.length);
    expect(settled.at(-1)).toMatchObject({ type: "system", text: "LOST" });

    // Without closing the turn (the old behaviour) the running tool holds back the notice.
    const stuck = [...state.entries.slice(0, 2).map((e) => (e.type === "tool" ? { ...e, status: "running" as const } : e)), state.entries.at(-1)!];
    expect(selectSettledEntries(stuck).map((e) => e.type)).toEqual(["user"]);
  });
});

describe("TOOL_DONE — 알림이 지목한 줄은 도구 결과 표시에서 뺀다", () => {
  const EN = "⚠️ Pre-check: the policy may block these tools in the scheduled run — read_file.";
  const KO = "⚠️ 사전 점검: 예약 실행 시 다음 도구가 정책에 막힐 수 있습니다 — read_file.";
  const NOTE_EN = "ℹ️ This schedule runs only while the Gateway is up.";
  const NOTE_KO = "이 예약은 Gateway 가 떠 있는 동안만 실행됩니다.";
  const START: ReplAction[] = [{ type: "RUN_START" }, { type: "TOOL_START", toolUseId: "t1", toolName: "cron_create" }];
  const done = (output: string, toolUseId = "t1"): ReplAction => ({ type: "TOOL_DONE", toolUseId, isError: false, output });

  function toolOutput(actions: ReplAction[], toolUseId = "t1"): string | undefined {
    const { state } = replay(actions);
    const tool = state.entries.find((e) => e.type === "tool" && e.toolUseId === toolUseId);
    return tool?.type === "tool" ? tool.output : undefined;
  }

  it("D-1 알림과 도구 결과가 다른 언어여도 지목된 줄이 빠진다", () => {
    expect(
      toolOutput([...START, { type: "SYSTEM_MESSAGE", text: KO, severity: "warning", toolResultText: EN }, done(`✅ Scheduled\n${EN}`)]),
    ).toBe("✅ Scheduled");
  });

  it("D-2 안내(info) 알림이 지목한 줄도 빠진다 — 심각도와 무관하다", () => {
    expect(
      toolOutput([...START, { type: "SYSTEM_MESSAGE", text: NOTE_KO, severity: "info", toolResultText: NOTE_EN }, done(`✅ Scheduled\n${NOTE_EN}`)]),
    ).toBe("✅ Scheduled");
  });

  it("D-3 여러 줄을 지목하면 전부 빠진다", () => {
    const lines = ["⚠️ one", "⚠️ two", "⚠️ three"].join("\n");
    expect(toolOutput([...START, { type: "SYSTEM_MESSAGE", text: KO, toolResultText: lines }, done(`✅ Scheduled\n${lines}`)])).toBe("✅ Scheduled");
  });

  it("D-4 지목한 줄 일부가 결과에 없으면 있는 줄만 빠지고 나머지는 그대로다", () => {
    const lines = ["⚠️ one", "⚠️ two", "⚠️ three"].join("\n");
    expect(
      toolOutput([...START, { type: "SYSTEM_MESSAGE", text: KO, toolResultText: lines }, done("✅ Scheduled\n⚠️ one\nkept\n⚠️ three")]),
    ).toBe("✅ Scheduled\nkept");
  });

  it("T-1181 알림은 도구 이름 자리표시를 채우기 전 줄을 싣는다 — 맨 이름·MCP 이름으로 채워진 결과 줄 모두 빠진다", () => {
    const template = "⚠️ Pre-check: not available (e.g. no {{tool:bash}}) — use {{tool:web_fetch}}.";
    for (const filled of [
      "⚠️ Pre-check: not available (e.g. no bash) — use web_fetch.",
      "⚠️ Pre-check: not available (e.g. no mcp__sponge__bash) — use mcp__sponge__web_fetch.",
    ]) {
      expect(
        toolOutput([...START, { type: "SYSTEM_MESSAGE", text: KO, toolResultText: template }, done(`✅ Scheduled\n${filled}`)]),
      ).toBe("✅ Scheduled");
    }
    // 이름이 다른 줄은 빠지지 않는다.
    expect(
      toolOutput([
        ...START,
        { type: "SYSTEM_MESSAGE", text: KO, toolResultText: template },
        done("✅ Scheduled\n⚠️ Pre-check: not available (e.g. no grep) — use web_fetch."),
      ]),
    ).toBe("✅ Scheduled\n⚠️ Pre-check: not available (e.g. no grep) — use web_fetch.");
  });

  it("D-5 줄을 지목하지 않은 알림은 글자가 같아도 아무것도 빼지 않는다", () => {
    expect(toolOutput([...START, { type: "SYSTEM_MESSAGE", text: KO, severity: "warning" }, done(`✅ 예약됨\n${KO}`)])).toBe(`✅ 예약됨\n${KO}`);
  });

  it("D-6 알림이 없으면 출력이 입력과 글자까지 같다", () => {
    const raw = `✅ Scheduled\n${EN}\n\n  trailing  \n`;
    expect(toolOutput([...START, done(raw)])).toBe(raw);
  });

  it("D-7 도구가 시작하기 전에 온 알림은 그 도구의 결과를 건드리지 않는다", () => {
    expect(
      toolOutput([{ type: "SYSTEM_MESSAGE", text: KO, severity: "warning", toolResultText: EN }, ...START, done(`✅ Scheduled\n${EN}`)]),
    ).toBe(`✅ Scheduled\n${EN}`);
  });

  it("D-8 알림을 낸 도구가 끝난 뒤 시작한 도구의 같은 줄은 남는다", () => {
    const actions: ReplAction[] = [
      ...START,
      { type: "SYSTEM_MESSAGE", text: KO, severity: "warning", toolResultText: EN },
      done(`✅ Scheduled\n${EN}`),
      { type: "TOOL_START", toolUseId: "t2", toolName: "bash" },
      done(`log line\n${EN}`, "t2"),
    ];
    expect(toolOutput(actions, "t1")).toBe("✅ Scheduled");
    expect(toolOutput(actions, "t2")).toBe(`log line\n${EN}`);
  });

  it("D-9 앞뒤 공백만 다른 줄은 빠지고, 더 긴 줄은 남는다", () => {
    const notice: ReplAction = { type: "SYSTEM_MESSAGE", text: KO, severity: "warning", toolResultText: EN };
    expect(toolOutput([...START, notice, done(`✅ Scheduled\n  ${EN} `)])).toBe("✅ Scheduled");
    expect(toolOutput([...START, notice, done(`✅ Scheduled\n${EN} (extra)`)])).toBe(`✅ Scheduled\n${EN} (extra)`);
  });

  it("D-10 경고와 안내가 함께 빠져도 남은 출력이 빈 줄로 끝나지 않는다", () => {
    const out = toolOutput([
      ...START,
      { type: "SYSTEM_MESSAGE", text: KO, severity: "warning", toolResultText: EN },
      { type: "SYSTEM_MESSAGE", text: NOTE_KO, severity: "info", toolResultText: NOTE_EN },
      done(`✅ Scheduled\n\n${EN}\n${NOTE_EN}`),
    ]);
    expect(out).toBe("✅ Scheduled");
  });
});
