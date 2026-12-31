import { describe, it, expect } from "vitest";
import { createReplReducer } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { ChatEntry } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";
import { initialState, isInputActive, mismatchResendMessage } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import type { ChatSendRejection } from "../../../../../src/adapters/channels/cli/ws-repl-client.js";

const replReducer = createReplReducer(cliText("ko").repl);

type ReplState = Parameters<typeof replReducer>[0];

function makeState(overrides: Partial<ReplState> = {}): ReplState {
  return {
    entries: [],
    sessionTrust: undefined,
    currentAssistantText: "",
    settledAssistantLength: 0,
    runEntriesFrom: 0,
    screenRewrites: 0,
    isRunning: false,
    runChannel: undefined,
    activeTools: new Map(),
    activeToolNames: new Map(),
    thinkingText: null,
    modal: null,
    tokenInput: null,
    tokenOutput: null,
    contextOccupied: null,
    availableModels: [],
    currentModel: undefined,
    currentModelDisplay: undefined,
    pickedModel: undefined,
    lastRunModel: undefined,
    lastRunSubstituted: false,
    lastRunEnd: null,
    inputPrefill: null,
    skillCatalog: [],
    queuedMessages: [],
    heldMessages: [],
    compactPending: false,
    isCompacting: false,
    compactNoticeAfterRun: null,
    noticesAfterRun: [],
    sessionKey: undefined,
    telegramBound: false,
    workspaceDir: undefined,
    pendingModelMismatch: null,
    modelSetCount: 0,
    cronJobs: [],
    systemJobs: [],
    bypassOn: false,
    ...overrides,
  };
}

// The window that owns the keys is one field, `modal` (T-1212). These read what each window used to be its own field for.
const modelPickerOpen = (s: ReplState): boolean => s.modal?.kind === "model-picker";
const skillPickerOf = (s: ReplState) => (s.modal?.kind === "skill-picker" ? s.modal.skills : null);
const sessionPickerOf = (s: ReplState) => (s.modal?.kind === "session-picker" ? s.modal.sessions : null);
const projectPromptOf = (s: ReplState) => (s.modal?.kind === "project-prompt" ? s.modal.prompt : null);
const usageOverlayOf = (s: ReplState) => (s.modal?.kind === "usage-overlay" ? { model: s.modal.model } : null);
const confirmOf = (s: ReplState) =>
  s.modal?.kind === "confirm" ? { requestId: s.modal.requestId, challenge: s.modal.challenge } : null;

describe("replReducer — /compact 상태 전이", () => {
  it("CP-5a: COMPACT_PENDING — compactPending: true + isRunning 변경 없음", () => {
    const s = makeState({ isRunning: true });
    const next = replReducer(s, { type: "COMPACT_PENDING" });
    expect(next.compactPending).toBe(true);
    expect(next.isRunning).toBe(true);
  });

  it("CP-5b: COMPACT_START — isCompacting: true, compactPending: false", () => {
    const s = makeState({ compactPending: true });
    const next = replReducer(s, { type: "COMPACT_START" });
    expect(next.isCompacting).toBe(true);
    expect(next.compactPending).toBe(false);
  });

  it("CP-5c: COMPACT_DONE — 상태 리셋 + 기록을 남기고 요약 경계 줄을 덧붙인다", () => {
    const entry: ChatEntry = { id: "x", type: "user", text: "old" };
    const s = makeState({ isCompacting: true, entries: [entry] });
    const next = replReducer(s, { type: "COMPACT_DONE", summary: "요약입니다." });
    expect(next.isCompacting).toBe(false);
    expect(next.compactPending).toBe(false);
    expect(next.entries).toHaveLength(2);
    expect(next.entries[0]).toEqual(entry);
    expect(next.entries[1]!.type).toBe("system");
    expect((next.entries[1] as { text: string }).text).toContain("요약입니다.");
  });

  it("CP-5d: COMPACT_FAILED — isCompacting: false, 상태 복원", () => {
    const s = makeState({ isCompacting: true });
    const next = replReducer(s, { type: "COMPACT_FAILED" });
    expect(next.isCompacting).toBe(false);
  });

  it("CP-5e: isRunning 중 COMPACT_PENDING 후 RUN_END → compactPending 유지", () => {
    let s = makeState();
    s = replReducer(s, { type: "COMPACT_PENDING" });
    s = replReducer(s, { type: "RUN_START" });
    s = replReducer(s, { type: "RUN_END" });
    expect(s.compactPending).toBe(true);
  });
});

describe("replReducer — context 점유량 (Token 경고)", () => {
  it("AC-8a: RUN_END가 summary.contextOccupiedTokens를 contextOccupied에 반영", () => {
    const s = makeState();
    const next = replReducer(s, {
      type: "RUN_END",
      summary: {
        sessionTotalInput: 1000,
        sessionTotalOutput: 500,
        contextOccupiedTokens: 60_000,
      },
    });
    expect(next.contextOccupied).toBe(60_000);
  });

  it("AC-8b: summary에 contextOccupiedTokens 없으면 기존 값 유지", () => {
    const s = makeState({ contextOccupied: 42_000 });
    const next = replReducer(s, {
      type: "RUN_END",
      summary: { sessionTotalInput: 1, sessionTotalOutput: 1 },
    });
    expect(next.contextOccupied).toBe(42_000);
  });

  it("AC-8c: COMPACT_DONE가 contextOccupied를 0으로 리셋", () => {
    const s = makeState({ contextOccupied: 150_000, isCompacting: true });
    const next = replReducer(s, { type: "COMPACT_DONE", summary: "요약" });
    expect(next.contextOccupied).toBe(0);
  });

  it("AC-8d: 대화 전환이 contextOccupied를 null로 리셋", () => {
    const s = makeState({ contextOccupied: 150_000 });
    const next = replReducer(s, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(next.contextOccupied).toBeNull();
  });
});

describe("replReducer — 큐 메시지 표시", () => {
  it("TC-01: QUEUE_MESSAGE — queuedMessages에 메시지 누적", () => {
    const s0 = makeState();
    const s1 = replReducer(s0, { type: "QUEUE_MESSAGE", text: "hello" });
    expect(s1.queuedMessages).toEqual(["hello"]);

    const s2 = replReducer(s1, { type: "QUEUE_MESSAGE", text: "world" });
    expect(s2.queuedMessages).toEqual(["hello", "world"]);
  });

  it("TC-02: RUN_START (큐 있음) — queuedMessages[0] → entries 이동, shift", () => {
    const s = makeState({ queuedMessages: ["msg-A", "msg-B"] });
    const next = replReducer(s, { type: "RUN_START" });

    expect(next.isRunning).toBe(true);
    expect(next.queuedMessages).toEqual(["msg-B"]);
    expect(next.entries).toHaveLength(1);
    expect(next.entries[0]).toMatchObject({ type: "user", text: "msg-A" });
    expect(typeof next.entries[0]!.id).toBe("string");
  });

  it("TC-03: RUN_START (빈 큐) — entries 변경 없음", () => {
    const s = makeState({ queuedMessages: [] });
    const next = replReducer(s, { type: "RUN_START" });

    expect(next.isRunning).toBe(true);
    expect(next.queuedMessages).toEqual([]);
    expect(next.entries).toHaveLength(0);
  });

  it("TC-04: RUN_START 연속 2회 — 메시지 하나씩 dequeue", () => {
    const s = makeState({ queuedMessages: ["first", "second"] });

    const s1 = replReducer(s, { type: "RUN_START" });
    expect(s1.entries[0]).toMatchObject({ text: "first" });
    expect(s1.queuedMessages).toEqual(["second"]);

    const s2 = replReducer(s1, { type: "RUN_START" });
    expect(s2.entries[1]).toMatchObject({ text: "second" });
    expect(s2.queuedMessages).toEqual([]);
  });

  it("TC-06: 대화 전환 — entries와 queuedMessages 모두 초기화", () => {
    const entry: ChatEntry = { id: "x", type: "user", text: "hi" };
    const s = makeState({ entries: [entry], queuedMessages: ["waiting"] });
    const next = replReducer(s, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });

    expect(next.entries).toEqual([]);
    expect(next.queuedMessages).toEqual([]);
  });

  it("TC-07: ADD_USER_ENTRY — entries에 직접 추가 (기존 경로 회귀)", () => {
    const s = makeState();
    const next = replReducer(s, { type: "ADD_USER_ENTRY", text: "direct" });

    expect(next.entries).toHaveLength(1);
    expect(next.entries[0]).toMatchObject({ type: "user", text: "direct" });
    expect(next.queuedMessages).toEqual([]);
  });

  it("TC-08: RUN_END — queuedMessages 변경 없음", () => {
    const s = makeState({ isRunning: true, queuedMessages: ["pending"], currentAssistantText: "reply" });
    const next = replReducer(s, { type: "RUN_END" });

    expect(next.isRunning).toBe(false);
    expect(next.queuedMessages).toEqual(["pending"]);
  });
});

describe("replReducer — 토큰 사용량 상태 전이", () => {
  it("AC-4: RUN_END with summary → tokenInput/Output이 null에서 number로 전이", () => {
    const s = makeState();
    const next = replReducer(s, {
      type: "RUN_END",
      summary: { sessionTotalInput: 150, sessionTotalOutput: 75 },
    });
    expect(next.tokenInput).toBe(150);
    expect(next.tokenOutput).toBe(75);
    expect(next.isRunning).toBe(false);
  });

  it("CT-18 (T-141): 캐시 누계 필드가 실린 요약도 입력·출력 표시를 바꾸지 않는다", () => {
    const summary = { sessionTotalInput: 150, sessionTotalOutput: 75, sessionTotalCacheRead: 900, sessionTotalCacheWrite: 30 };
    const withCache = replReducer(makeState(), { type: "RUN_END", summary });
    const without = replReducer(makeState(), { type: "RUN_END", summary: { sessionTotalInput: 150, sessionTotalOutput: 75 } });
    expect(withCache.tokenInput).toBe(without.tokenInput);
    expect(withCache.tokenOutput).toBe(without.tokenOutput);
  });

  it("AC-5: RUN_END without summary → tokenInput/Output null 유지", () => {
    const s = makeState();
    const next = replReducer(s, { type: "RUN_END" });
    expect(next.tokenInput).toBeNull();
    expect(next.tokenOutput).toBeNull();
  });

  it("AC-6: RUN_END with sessionTotalInput=0 → tokenInput이 0 (null 아님)", () => {
    const s = makeState();
    const next = replReducer(s, {
      type: "RUN_END",
      summary: { sessionTotalInput: 0, sessionTotalOutput: 0 },
    });
    expect(next.tokenInput).toBe(0);
    expect(next.tokenOutput).toBe(0);
  });

  it("누적: 두 번째 RUN_END → sessionTotalInput 값으로 덮어씀", () => {
    let s = makeState();
    s = replReducer(s, {
      type: "RUN_END",
      summary: { sessionTotalInput: 100, sessionTotalOutput: 50 },
    });
    s = replReducer(s, {
      type: "RUN_END",
      summary: { sessionTotalInput: 250, sessionTotalOutput: 130 },
    });
    expect(s.tokenInput).toBe(250);
    expect(s.tokenOutput).toBe(130);
  });
});

describe("replReducer — defaultModel mismatch 차단", () => {
  const profiles = [
    { profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false },
  ];

  it("DEFAULT_MODEL_MISMATCH_BLOCKED → ModelPicker 강제 오픈 + pendingModelMismatch 설정 + 경고 엔트리 추가", () => {
    const s = replReducer(makeState(), {
      type: "DEFAULT_MODEL_MISMATCH_BLOCKED",
      savedProfileId: "anthropic/claude-sonnet-4-6-renamed",
      fallbackProfileId: "anthropic/claude-a",
      profiles,
      originalMessage: "hello",
    });
    expect(modelPickerOpen(s)).toBe(true);
    expect(s.availableModels).toEqual(profiles);
    expect(s.pendingModelMismatch).toEqual({
      savedProfileId: "anthropic/claude-sonnet-4-6-renamed",
      fallbackProfileId: "anthropic/claude-a",
      originalMessage: "hello",
    });
    expect(s.entries).toHaveLength(1);
    expect(s.entries[0]).toMatchObject({ type: "system" });
  });

  it("MODEL_SET → pendingModelMismatch 클리어 + isModelPickerOpen false", () => {
    let s = replReducer(makeState(), {
      type: "DEFAULT_MODEL_MISMATCH_BLOCKED",
      savedProfileId: "anthropic/claude-sonnet-4-6-renamed",
      fallbackProfileId: "anthropic/claude-a",
      profiles,
      originalMessage: "hello",
    });
    s = replReducer(s, { type: "MODEL_SET", profileId: "anthropic/claude-a", modelDisplay: "claude-a" });
    expect(s.pendingModelMismatch).toBeNull();
    expect(modelPickerOpen(s)).toBe(false);
    expect(s.currentModel).toBe("anthropic/claude-a");
  });
});

/**
 * TC-02 — provider fallback 표시를 위한 run 단위 상태 전이.
 *
 * fallback 판정 자체는 StatusBar의 computeModelSegment가 하고, reducer는 "직전에
 * 완료된 run의 모델과 그것이 대체였는가"라는 사실만 보관한다.
 */
describe("replReducer — 직전 run의 모델·대체 여부 (fallback 표시용)", () => {
  it("TC-02-1: RUN_END(summary.model 있음) → lastRunModel·lastRunSubstituted 갱신", () => {
    const next = replReducer(makeState(), {
      type: "RUN_END",
      summary: { model: "gpt-5", substituted: true, sessionTotalInput: 10, sessionTotalOutput: 5 },
    });
    expect(next.lastRunModel).toBe("gpt-5");
    expect(next.lastRunSubstituted).toBe(true);
  });

  it("TC-02-2: 같은 액션이 토큰 갱신도 계속 수행한다 (회귀 방어)", () => {
    const next = replReducer(makeState(), {
      type: "RUN_END",
      summary: { model: "gpt-5", substituted: true, sessionTotalInput: 10, sessionTotalOutput: 5 },
    });
    expect(next.tokenInput).toBe(10);
    expect(next.tokenOutput).toBe(5);
  });

  it("TC-02-3: 실패한 run(summary 없음)은 직전 사실을 지우지 않는다", () => {
    const s = makeState({ lastRunModel: "gpt-5", lastRunSubstituted: true });
    const next = replReducer(s, { type: "RUN_END", error: "boom" });
    expect(next.lastRunModel).toBe("gpt-5");
    expect(next.lastRunSubstituted).toBe(true);
  });

  it("TC-02-4: 다음 run이 쓰려던 모델로 끝나면 대체 표시가 꺼진다 (배지 해제)", () => {
    const s = makeState({ lastRunModel: "gpt-5", lastRunSubstituted: true });
    const next = replReducer(s, {
      type: "RUN_END",
      summary: { model: "claude", sessionTotalInput: 1, sessionTotalOutput: 1 },
    });
    expect(next.lastRunModel).toBe("claude");
    expect(next.lastRunSubstituted).toBe(false);
  });

  it("TC-02-5: 대화 전환은 직전 run 사실을 초기화한다", () => {
    const s = makeState({ lastRunModel: "gpt-5", lastRunSubstituted: true });
    const next = replReducer(s, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(next.lastRunModel).toBeUndefined();
    expect(next.lastRunSubstituted).toBe(false);
  });

  it("TC-02-6: RUN_START는 직전 run 사실을 건드리지 않는다 (실행 중 깜빡임 방지)", () => {
    const s = makeState({ lastRunModel: "gpt-5", lastRunSubstituted: true });
    const next = replReducer(s, { type: "RUN_START" });
    expect(next.lastRunModel).toBe("gpt-5");
    expect(next.lastRunSubstituted).toBe(true);
  });

  it("TC-02-7: model과 대체 여부는 항상 짝으로 갱신된다", () => {
    const first = replReducer(makeState(), {
      type: "RUN_END",
      summary: { model: "x", substituted: true, sessionTotalInput: 1, sessionTotalOutput: 1 },
    });
    // summary 없는 종료가 뒤따라도 model만 옛 값·대체 여부만 새 값 같은 조합이 생기지 않는다
    const second = replReducer(first, { type: "RUN_END" });
    expect(second.lastRunModel).toBe("x");
    expect(second.lastRunSubstituted).toBe(true);
  });

  it("U6 처음 상태는 대체가 아니다", () => {
    expect(initialState().lastRunSubstituted).toBe(false);
  });

  it("TC-02-8: MODEL_SET은 직전 run 사실을 초기화한다 (새 모델의 run이 실패해도 옛 모델 배지가 영구 고정되지 않도록)", () => {
    const s = makeState({ lastRunModel: "gpt-5", lastRunSubstituted: true });
    const next = replReducer(s, { type: "MODEL_SET", profileId: "google/gemini-3.7-flash", modelDisplay: "gemini-3.7-flash" });
    expect(next.lastRunModel).toBeUndefined();
    expect(next.lastRunSubstituted).toBe(false);
    expect(next.currentModelDisplay).toBe("gemini-3.7-flash");
  });
});

describe("SET_SESSION_TRUST", () => {
  it("TC-4.4: 신뢰 좌표를 갱신하고 다른 필드는 건드리지 않는다", () => {
    const before = makeState({ sessionKey: "project:daily:cli:main" });
    const after = replReducer(before, { type: "SET_SESSION_TRUST", trust: { reach: "third-party", trust: "third-party" } });
    expect(after.sessionTrust).toEqual({ reach: "third-party", trust: "third-party" });
    expect(after.sessionKey).toBe("project:daily:cli:main");
    expect(after.isRunning).toBe(before.isRunning);
  });

  it("TC-4.5: 초기 상태의 신뢰 좌표는 미상이다 (서버가 알려주기 전까진 표시 안 함)", () => {
    expect(makeState().sessionTrust).toBeUndefined();
  });
});

describe("SET_WORKSPACE_DIR", () => {
  it("workspaceDir을 갱신하고 다른 필드는 건드리지 않는다", () => {
    const before = makeState({ sessionKey: "project:daily:cli:main" });
    const after = replReducer(before, { type: "SET_WORKSPACE_DIR", workspaceDir: "~/.sponge/projects/daily" });
    expect(after.workspaceDir).toBe("~/.sponge/projects/daily");
    expect(after.sessionKey).toBe("project:daily:cli:main");
  });

  it("초기 상태의 workspaceDir은 undefined다 (배너가 값을 기다린다)", () => {
    expect(makeState().workspaceDir).toBeUndefined();
  });
});

describe("SET_TELEGRAM_BINDING", () => {
  it("AC-14: telegramBound를 갱신하고 다른 필드는 건드리지 않는다", () => {
    const before = makeState({ sessionKey: "project:daily:cli:main" });
    const after = replReducer(before, { type: "SET_TELEGRAM_BINDING", telegramBound: true });
    expect(after.telegramBound).toBe(true);
    expect(after.sessionKey).toBe("project:daily:cli:main");
    expect(after.isRunning).toBe(before.isRunning);
  });

  it("AC-15: 초기 상태의 telegramBound는 false다 (배지 없음이 기본값)", () => {
    expect(makeState().telegramBound).toBe(false);
  });
});

describe("SET_CRON_ACTIVITY·CRON_JOBS_SNAPSHOT — 예약별 상태 (T-185)", () => {
  const ev = (jobId: string, status: "running" | "idle", extra: { nextRunAtMs?: number; projectId?: string } = {}) => ({
    jobId,
    name: jobId,
    status,
    ...extra,
  });

  it("초기 상태의 cronJobs 는 비어 있다 (배지 없음)", () => {
    expect(makeState().cronJobs).toEqual([]);
  });

  it("다른 필드는 건드리지 않는다", () => {
    const before = makeState({ sessionKey: "project:daily:cli:main" });
    const after = replReducer(before, { type: "SET_CRON_ACTIVITY", activity: ev("j1", "running") });
    expect(after.sessionKey).toBe("project:daily:cli:main");
    expect(after.isRunning).toBe(before.isRunning);
  });

  it("C-16 다른 예약의 이벤트가 앞 예약의 실행 중을 덮지 않는다", () => {
    let state = replReducer(makeState(), { type: "SET_CRON_ACTIVITY", activity: ev("x", "running", { projectId: "p" }) });
    state = replReducer(state, { type: "SET_CRON_ACTIVITY", activity: ev("y", "idle", { nextRunAtMs: 500, projectId: "p" }) });
    expect(state.cronJobs).toEqual(
      expect.arrayContaining([
        { jobId: "x", running: true, projectId: "p" },
        { jobId: "y", running: false, nextRunAtMs: 500, projectId: "p" },
      ]),
    );
    expect(state.cronJobs).toHaveLength(2);
  });

  it("C-17 같은 예약의 이벤트는 갈아끼운다 (중복 항목 없음)", () => {
    let state = replReducer(makeState(), { type: "SET_CRON_ACTIVITY", activity: ev("x", "running") });
    state = replReducer(state, { type: "SET_CRON_ACTIVITY", activity: ev("x", "idle", { nextRunAtMs: 900 }) });
    expect(state.cronJobs).toEqual([{ jobId: "x", running: false, nextRunAtMs: 900 }]);
  });

  it("C-18 다음 회차 없는 idle 은 항목을 뺀다 — 없는 예약이어도 오류 없다", () => {
    let state = replReducer(makeState(), { type: "SET_CRON_ACTIVITY", activity: ev("x", "running") });
    state = replReducer(state, { type: "SET_CRON_ACTIVITY", activity: ev("x", "idle") });
    expect(state.cronJobs).toEqual([]);
    const untouched = replReducer(state, { type: "SET_CRON_ACTIVITY", activity: ev("ghost", "idle") });
    expect(untouched.cronJobs).toEqual([]);
  });

  it("C-15 스냅샷은 목록을 통째로 바꾼다 — 앞 항목이 남지 않는다", () => {
    let state = replReducer(makeState(), { type: "SET_CRON_ACTIVITY", activity: ev("old", "running", { projectId: "p" }) });
    state = replReducer(state, {
      type: "CRON_JOBS_SNAPSHOT",
      jobs: [{ jobId: "a", running: true }, { jobId: "b", running: false, nextRunAtMs: 42 }],
    });
    expect(state.cronJobs).toEqual([{ jobId: "a", running: true }, { jobId: "b", running: false, nextRunAtMs: 42 }]);
    expect(replReducer(state, { type: "CRON_JOBS_SNAPSHOT", jobs: [] }).cronJobs).toEqual([]);
  });
});

/**
 * 시스템 메시지 심각도 (OQ4-b).
 *
 * 이 항목 하나가 `/help` 안내부터 정책 경고까지 전부 나르는데 색이 하나뿐이라 경고가
 * 안내에 묻혔다 — 원인은 이모지가 아니라 **심각도가 없다는 것**이었다.
 */
describe("시스템 메시지 심각도", () => {
  it("SYSTEM_MESSAGE에 severity를 실으면 엔트리에 남는다", () => {
    const after = replReducer(makeState(), {
      type: "SYSTEM_MESSAGE",
      text: "⚠️ 사전 점검 실패",
      severity: "warning",
    });
    const last = after.entries.at(-1) as ChatEntry & { severity?: string };
    expect(last.type).toBe("system");
    expect(last.severity).toBe("warning");
  });

  it("ADD_SYSTEM_ENTRY도 같은 축을 쓴다", () => {
    const after = replReducer(makeState(), {
      type: "ADD_SYSTEM_ENTRY",
      text: "경고",
      severity: "warning",
    });
    expect((after.entries.at(-1) as ChatEntry & { severity?: string }).severity).toBe("warning");
  });

  it("S-2 toolResultText 는 엔트리에 실리되 표시(text·severity)는 그대로다 — 미지정이면 필드가 생기지 않는다", () => {
    const withText = replReducer(makeState(), { type: "SYSTEM_MESSAGE", text: "안내", severity: "info", toolResultText: "X" });
    expect(withText.entries.at(-1)).toMatchObject({ type: "system", text: "안내", severity: "info", toolResultText: "X" });
    const without = replReducer(makeState(), { type: "SYSTEM_MESSAGE", text: "안내" });
    expect("toolResultText" in without.entries.at(-1)!).toBe(false);
  });

  it("severity 미지정은 필드를 만들지 않는다 — 기존 동작(info 렌더) 유지", () => {
    const after = replReducer(makeState(), { type: "SYSTEM_MESSAGE", text: "/help 안내" });
    expect((after.entries.at(-1) as ChatEntry & { severity?: string }).severity).toBeUndefined();
  });
});

describe("replReducer — 스킬 피커 (/skills)", () => {
  const skills = [
    { name: "deploy", tier: "active" as const, description: "배포" },
    { name: "draft-x", tier: "pending" as const },
  ];

  it("SKILL_PICKER_OPEN → 항목 보유·열림, 다른 필드 불변", () => {
    const entry: ChatEntry = { id: "e", type: "user", text: "hi" };
    const s = makeState({ entries: [entry], isRunning: true });
    const next = replReducer(s, { type: "SKILL_PICKER_OPEN", skills });
    expect(skillPickerOf(next)).toEqual(skills);
    expect(next.entries).toEqual([entry]);
    expect(next.isRunning).toBe(true);
  });

  it("SKILL_PICKER_CLOSE → 닫힘", () => {
    const s = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills });
    expect(skillPickerOf(replReducer(s, { type: "SKILL_PICKER_CLOSE" }))).toBeNull();
  });

  it("피커가 열려 있으면 입력창 비활성 — 스킬·모델 어느 쪽이든", () => {
    const base = makeState();
    expect(isInputActive(base)).toBe(true);
    const opened = replReducer(base, { type: "SKILL_PICKER_OPEN", skills });
    expect(isInputActive(opened)).toBe(false);
    expect(isInputActive(replReducer(opened, { type: "SKILL_PICKER_CLOSE" }))).toBe(true);
    expect(isInputActive(makeState({ modal: { kind: "model-picker" } }))).toBe(false);
  });

  it("모델 피커가 열려 있으면 스킬 피커는 열리지 않는다", () => {
    const s = makeState({ modal: { kind: "model-picker" } });
    const next = replReducer(s, { type: "SKILL_PICKER_OPEN", skills });
    expect(skillPickerOf(next)).toBeNull();
    expect(modelPickerOpen(next)).toBe(true);
  });

  it("스킬 피커가 열린 상태에서 모델 피커가 뜨면 스킬 피커는 닫힌다", () => {
    const opened = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills });
    const viaModels = replReducer(opened, { type: "MODELS_RECEIVED", models: [], openPicker: true });
    expect(modelPickerOpen(viaModels) && skillPickerOf(viaModels) !== null).toBe(false);
    expect(skillPickerOf(viaModels)).toBeNull();
    const viaMismatch = replReducer(opened, {
      type: "DEFAULT_MODEL_MISMATCH_BLOCKED",
      savedProfileId: "a", fallbackProfileId: "b", profiles: [], originalMessage: "m",
    });
    expect(skillPickerOf(viaMismatch)).toBeNull();
  });

  it("MODELS_RECEIVED(openPicker:false)는 열린 스킬 피커를 건드리지 않는다", () => {
    const opened = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills });
    const next = replReducer(opened, { type: "MODELS_RECEIVED", models: [], openPicker: false });
    expect(skillPickerOf(next)).toEqual(skills);
  });
});

describe("replReducer — 스킬 피커 선택 → 입력창 채우기", () => {
  const skills = [
    { name: "deploy", tier: "active" as const },
    { name: "draft-x", tier: "pending" as const },
  ];
  const open = () => replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills });

  it("활성 스킬 선택 → 피커 닫힘 + `/이름 ` prefill", () => {
    const next = replReducer(open(), { type: "SKILL_PICKER_PICK", name: "deploy", tier: "active" });
    expect(skillPickerOf(next)).toBeNull();
    expect(next.inputPrefill?.text).toBe("/deploy ");
  });

  it("초안 선택 → 피커 닫힘, prefill 없음", () => {
    const next = replReducer(open(), { type: "SKILL_PICKER_PICK", name: "draft-x", tier: "pending" });
    expect(skillPickerOf(next)).toBeNull();
    expect(next.inputPrefill).toBeNull();
  });

  it("초안 선택은 기존 prefill을 건드리지 않는다", () => {
    const base = makeState({ modal: { kind: "skill-picker", skills: skills }, inputPrefill: { text: "/a ", id: 4 } });
    const next = replReducer(base, { type: "SKILL_PICKER_PICK", name: "draft-x", tier: "pending" });
    expect(next.inputPrefill).toBe(base.inputPrefill);
  });

  it("같은 스킬을 연속으로 골라도 id가 증가한다 (두 번째도 적용)", () => {
    const first = replReducer(open(), { type: "SKILL_PICKER_PICK", name: "deploy", tier: "active" });
    const reopened = replReducer(first, { type: "SKILL_PICKER_OPEN", skills });
    const second = replReducer(reopened, { type: "SKILL_PICKER_PICK", name: "deploy", tier: "active" });
    expect(second.inputPrefill?.text).toBe(first.inputPrefill?.text);
    expect(second.inputPrefill!.id).toBe(first.inputPrefill!.id + 1);
  });

  it("다른 필드는 보존된다", () => {
    const entry: ChatEntry = { id: "e", type: "user", text: "hi" };
    const base = makeState({ entries: [entry], isRunning: true, modal: { kind: "skill-picker", skills: skills } });
    const next = replReducer(base, { type: "SKILL_PICKER_PICK", name: "deploy", tier: "active" });
    expect(next.entries).toBe(base.entries);
    expect(next.isRunning).toBe(true);
  });

  it("닫힌 피커에 늦게 온 선택은 무시한다 (상태 불변)", () => {
    const base = makeState();
    expect(replReducer(base, { type: "SKILL_PICKER_PICK", name: "deploy", tier: "active" })).toBe(base);
  });
});

describe("replReducer — 스킬 카탈로그", () => {
  it("SKILL_CATALOG_SET은 목록을 통째로 교체한다", () => {
    const a = replReducer(makeState(), { type: "SKILL_CATALOG_SET", skills: [{ name: "x" }, { name: "y", description: "d" }] });
    expect(a.skillCatalog).toEqual([{ name: "x" }, { name: "y", description: "d" }]);
    const b = replReducer(a, { type: "SKILL_CATALOG_SET", skills: [{ name: "z" }] });
    expect(b.skillCatalog).toEqual([{ name: "z" }]);
  });
});

describe("replReducer — 압축 중 입력 보류", () => {
  it("D1 U1 초기값은 빈 목록이다", () => {
    expect(makeState().heldMessages).toEqual([]);
  });

  it("D1 U2 HOLD_MESSAGE는 순서대로 쌓이고 queuedMessages와 섞이지 않는다", () => {
    const a = replReducer(makeState(), { type: "HOLD_MESSAGE", text: "a" });
    const b = replReducer(a, { type: "HOLD_MESSAGE", text: "b" });
    expect(b.heldMessages).toEqual(["a", "b"]);
    expect(b.queuedMessages).toEqual([]);
  });

  it("D1 U3 HELD_CLEAR는 보류분만 비운다", () => {
    const s = makeState({ heldMessages: ["a", "b"], queuedMessages: ["q"], isCompacting: true });
    const next = replReducer(s, { type: "HELD_CLEAR" });
    expect(next.heldMessages).toEqual([]);
    expect(next.queuedMessages).toEqual(["q"]);
    expect(next.isCompacting).toBe(true);
  });

  it("D5 U4 대화 전환(/clear)은 압축 중 표시·예약·보류분을 함께 초기화한다", () => {
    const s = makeState({ isCompacting: true, compactPending: true, heldMessages: ["a"], queuedMessages: ["q"] });
    const next = replReducer(s, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(next.isCompacting).toBe(false);
    expect(next.compactPending).toBe(false);
    expect(next.heldMessages).toEqual([]);
    expect(next.queuedMessages).toEqual([]);
  });

  it("D1 U5 압축 종료 액션(DONE·SKIPPED·FAILED)은 isCompacting만 끄고 보류분은 건드리지 않는다", () => {
    for (const action of [
      { type: "COMPACT_DONE", summary: "s" },
      { type: "COMPACT_SKIPPED" },
      { type: "COMPACT_FAILED" },
    ] as const) {
      const s = replReducer(makeState({ heldMessages: ["a"] }), { type: "COMPACT_START" });
      expect(s.isCompacting).toBe(true);
      const next = replReducer(s, action);
      expect(next.isCompacting).toBe(false);
      expect(next.heldMessages).toEqual(["a"]);
    }
  });
});

describe("/usage 전체 화면 상태", () => {
  const model = (name: string) => ({ hint: { keys: [], text: name }, chapters: [] });
  const skills = [{ name: "a", tier: "active" as const }];

  it("열면 모델을 보유하고 입력이 비활성이며 닫으면 다시 활성이다", () => {
    const opened = replReducer(makeState(), { type: "USAGE_OVERLAY_OPEN", model: model("본문") });
    expect(usageOverlayOf(opened)).toEqual({ model: model("본문") });
    expect(isInputActive(opened)).toBe(false);
    const closed = replReducer(opened, { type: "USAGE_OVERLAY_CLOSE" });
    expect(usageOverlayOf(closed)).toBeNull();
    expect(isInputActive(closed)).toBe(true);
  });

  it("선택기가 열려 있으면 열리지 않는다", () => {
    const withSkill = makeState({ modal: { kind: "skill-picker", skills: skills } });
    expect(replReducer(withSkill, { type: "USAGE_OVERLAY_OPEN", model: model("x") })).toBe(withSkill);
    const withModel = makeState({ modal: { kind: "model-picker" } });
    expect(replReducer(withModel, { type: "USAGE_OVERLAY_OPEN", model: model("x") })).toBe(withModel);
  });

  it("오버레이가 열려 있으면 스킬 선택기는 열리지 않는다", () => {
    const opened = replReducer(makeState(), { type: "USAGE_OVERLAY_OPEN", model: model("x") });
    const next = replReducer(opened, { type: "SKILL_PICKER_OPEN", skills });
    expect(skillPickerOf(next)).toBeNull();
    expect(usageOverlayOf(next)).toEqual({ model: model("x") });
  });

  it("권한 요청 대기 중에는 열리지 않고, 요청이 도착하면 열려 있던 오버레이가 닫힌다", () => {
    const challenge = { command: "c", kind: "bash", toolName: "bash", mode: "write", paths: [] } as never;
    const opened = replReducer(makeState(), { type: "USAGE_OVERLAY_OPEN", model: model("x") });
    const asked = replReducer(opened, { type: "PERMISSION_CHALLENGE", requestId: "r1", challenge });
    expect(usageOverlayOf(asked)).toBeNull();
    expect(confirmOf(asked)).not.toBeNull();
    expect(usageOverlayOf(replReducer(asked, { type: "USAGE_OVERLAY_OPEN", model: model("y") }))).toBeNull();
  });

  it("새 세션과 모델 선택기 열기는 오버레이를 닫는다", () => {
    const opened = replReducer(makeState(), { type: "USAGE_OVERLAY_OPEN", model: model("x") });
    expect(usageOverlayOf(replReducer(opened, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] }))).toBeNull();
    expect(usageOverlayOf(replReducer(opened, { type: "MODELS_RECEIVED", models: [], openPicker: true }))).toBeNull();
  });
});

describe("replReducer — 압축 경계 줄 (T-005 D5·D6)", () => {
  const ko = cliText("ko").repl;
  const user = (id: string, text: string): ChatEntry => ({ id, type: "user", text });
  const assistant = (id: string, text: string): ChatEntry => ({ id, type: "assistant", text });
  const texts = (entries: ChatEntry[]) => entries.map((e) => `${e.type}:${(e as { text?: string }).text ?? ""}`);

  it("RD-1: run 이 아닐 때 COMPACT_DONE 은 기록을 그대로 두고 끝에 경계 줄을 붙인다", () => {
    const a = user("a", "질문");
    const b = assistant("b", "답");
    const s = makeState({ entries: [a, b], contextOccupied: 9000, isCompacting: true, compactPending: true });
    const next = replReducer(s, { type: "COMPACT_DONE", summary: "요약" });
    expect(next.entries.slice(0, 2)).toEqual([a, b]);
    expect(texts(next.entries)).toEqual(["user:질문", "assistant:답", "system:[compact] 요약"]);
    expect(next.contextOccupied).toBe(0);
    expect(next.isCompacting).toBe(false);
    expect(next.compactPending).toBe(false);
    expect(next.compactNoticeAfterRun).toBeNull();
  });

  it("RD-2: 요약이 비면 compactDone 문구를 붙이고 앞 기록은 남긴다", () => {
    const a = user("a", "질문");
    const next = replReducer(makeState({ entries: [a] }), { type: "COMPACT_DONE", summary: "" });
    expect(next.entries[0]).toEqual(a);
    expect(texts(next.entries).at(-1)).toBe(`system:${ko.compactDone}`);
  });

  it("RD-3: run 중 COMPACT_DONE 은 기록·진행 중인 답을 건드리지 않고 경계 줄을 미룬다", () => {
    const q = user("q", "질문");
    const s = makeState({ isRunning: true, currentAssistantText: "답", entries: [q] });
    const next = replReducer(s, { type: "COMPACT_DONE", summary: "요약" });
    expect(next.entries).toEqual([q]);
    expect(next.currentAssistantText).toBe("답");
    expect(next.compactNoticeAfterRun).toBe("[compact] 요약");
  });

  it("RD-4: 이어지는 RUN_END 는 답 뒤에 경계 줄을 붙이고 contextOccupied 를 0 으로 둔다", () => {
    const q = user("q", "질문");
    let s = makeState({ isRunning: true, currentAssistantText: "답", entries: [q], contextOccupied: 7000 });
    s = replReducer(s, { type: "COMPACT_DONE", summary: "요약" });
    s = replReducer(s, { type: "RUN_END", summary: { sessionTotalInput: 1, sessionTotalOutput: 1, contextOccupiedTokens: 180_000 } });
    expect(texts(s.entries)).toEqual(["user:질문", "assistant:답", "system:[compact] 요약"]);
    expect(s.compactNoticeAfterRun).toBeNull();
    expect(s.contextOccupied).toBe(0);
    expect(s.currentAssistantText).toBe("");
  });

  it("RD-5: 오류로 끝난 RUN_END 도 답·오류 줄 뒤에 경계 줄을 붙인다", () => {
    let s = makeState({ isRunning: true, currentAssistantText: "답", entries: [user("q", "질문")] });
    s = replReducer(s, { type: "COMPACT_DONE", summary: "요약" });
    s = replReducer(s, { type: "RUN_END", error: "boom" });
    expect(texts(s.entries)).toEqual(["user:질문", "assistant:답", "system:[error] boom", "system:[compact] 요약"]);
    expect(s.compactNoticeAfterRun).toBeNull();
  });

  it("RD-6: 대화 전환은 미룬 경계 줄을 버린다", () => {
    let s = makeState({ isRunning: true, currentAssistantText: "답" });
    s = replReducer(s, { type: "COMPACT_DONE", summary: "요약" });
    s = replReducer(s, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(s.compactNoticeAfterRun).toBeNull();
    expect(texts(s.entries).some((t) => t.includes("[compact]"))).toBe(false);
  });

  it("RD-7: 미룬 줄이 없으면 RUN_END 는 run 요약의 점유량을 쓴다", () => {
    const next = replReducer(makeState({ isRunning: true }), {
      type: "RUN_END",
      summary: { sessionTotalInput: 1, sessionTotalOutput: 1, contextOccupiedTokens: 5000 },
    });
    expect(next.contextOccupied).toBe(5000);
  });

  it("RD-8: initialState 의 미룬 경계 줄은 null", () => {
    expect(initialState().compactNoticeAfterRun).toBeNull();
  });

  it("RD-9: 남은 경계 줄은 다음 RUN_START 가 새 사용자 줄 앞에 붙인다", () => {
    const s = makeState({
      compactNoticeAfterRun: "[compact] 요약",
      entries: [user("q", "질문"), assistant("b", "답")],
      queuedMessages: ["다음"],
    });
    const next = replReducer(s, { type: "RUN_START" });
    expect(texts(next.entries)).toEqual(["user:질문", "assistant:답", "system:[compact] 요약", "user:다음"]);
    expect(next.compactNoticeAfterRun).toBeNull();
  });

  it("RD-10: 큐가 비어도 RUN_START 는 남은 경계 줄을 끝에 붙이고 비운다", () => {
    const s = makeState({ compactNoticeAfterRun: "[compact] 요약", entries: [user("q", "질문")] });
    const next = replReducer(s, { type: "RUN_START" });
    expect(texts(next.entries)).toEqual(["user:질문", "system:[compact] 요약"]);
    expect(next.compactNoticeAfterRun).toBeNull();
  });

  it("RD-11: 결과 불명은 보류를 풀고 실패 문구가 아닌 compactUnresolved 줄을 남긴다", () => {
    let s = makeState({ isCompacting: true, heldMessages: ["a"] });
    s = replReducer(s, { type: "COMPACT_FAILED" });
    s = replReducer(s, { type: "ADD_SYSTEM_ENTRY", text: ko.compactUnresolved("why") });
    expect(s.isCompacting).toBe(false);
    const last = (s.entries.at(-1) as { text: string }).text;
    expect(last).toBe(ko.compactUnresolved("why"));
    expect(last).not.toBe(ko.compactFailed("why"));
  });
});

describe("replReducer — /resume 피커와 화면 복원 (T-021)", () => {
  const SESSIONS = [{ sessionId: "s-a", closedAt: "2026-10-19T00:00:00.000Z", preview: "첫 줄" }];
  const RESTORED: ChatEntry[] = [
    { id: "restored-0", type: "user", text: "질문" },
    { id: "restored-1", type: "tool", toolUseId: "restored-1", toolName: "bash", status: "done" },
    { id: "restored-2", type: "assistant", text: "답" },
  ];

  it("C-50 SESSION_PICKER_OPEN 동안 입력이 막히고, CLOSE 하면 풀린다", () => {
    const opened = replReducer(makeState(), { type: "SESSION_PICKER_OPEN", sessions: SESSIONS });
    expect(sessionPickerOf(opened)).toEqual(SESSIONS);
    expect(isInputActive(opened)).toBe(false);
    const closed = replReducer(opened, { type: "SESSION_PICKER_CLOSE" });
    expect(sessionPickerOf(closed)).toBeNull();
    expect(isInputActive(closed)).toBe(true);
  });

  it("C-50 다른 피커·오버레이가 열려 있으면 열리지 않고, 열린 동안 스킬 피커도 열리지 않는다", () => {
    expect(sessionPickerOf(replReducer(makeState({ modal: { kind: "model-picker" } }), { type: "SESSION_PICKER_OPEN", sessions: SESSIONS }))).toBeNull();
    expect(sessionPickerOf(replReducer(makeState({ modal: { kind: "skill-picker", skills: [] } }), { type: "SESSION_PICKER_OPEN", sessions: SESSIONS }))).toBeNull();
    const opened = replReducer(makeState(), { type: "SESSION_PICKER_OPEN", sessions: SESSIONS });
    expect(skillPickerOf(replReducer(opened, { type: "SKILL_PICKER_OPEN", skills: [] }))).toBeNull();
    // 모델 피커(강제 재선택 포함)가 열리면 세션 피커를 닫는다 — 스킬 피커와 같은 규칙.
    expect(sessionPickerOf(replReducer(opened, { type: "MODELS_RECEIVED", models: [], openPicker: true }))).toBeNull();
  });

  it("C-51 resume 전환 — entries 는 그 3개, 나머지는 clear 전환과 같은 필드가 초기화", () => {
    const busy = makeState({
      entries: [{ id: "old", type: "user", text: "지금 대화" }],
      currentAssistantText: "x",
      thinkingText: "t",
      queuedMessages: ["q"],
      heldMessages: ["h"],
      contextOccupied: 10,
      lastRunModel: "m",
      lastRunSubstituted: true,
      isCompacting: true,
      compactPending: true,
      compactNoticeAfterRun: "n",
    });
    const restored = replReducer(busy, { type: "CONVERSATION_CHANGED", why: "resume", entries: RESTORED });
    const fresh = replReducer(busy, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(restored.entries).toEqual(RESTORED);
    const { entries: _r, bypassOn: _rb, ...restRestored } = restored;
    const { entries: _f, bypassOn: _fb, ...restFresh } = fresh;
    expect(restRestored).toEqual(restFresh);
    expect(restored.queuedMessages).toEqual([]);
    expect(restored.isCompacting).toBe(false);
    expect(restored.compactPending).toBe(false);
  });

  it.each([true, false])("C-52 PM-14 resume 전환은 bypassOn(%s) 을 그대로 둔다", (bypassOn) => {
    const next = replReducer(makeState({ bypassOn }), { type: "CONVERSATION_CHANGED", why: "resume", entries: RESTORED });
    expect(next.bypassOn).toBe(bypassOn);
  });

  // T-1213: bypass follows only the server's answers; clearing or swapping the screen leaves it alone.
  it.each([true, false])("R1 clear 전환은 bypassOn(%s) 을 건드리지 않는다", (bypassOn) => {
    expect(replReducer(makeState({ bypassOn }), { type: "CONVERSATION_CHANGED", why: "clear", entries: [] }).bypassOn).toBe(bypassOn);
  });

  it("R2 bypassOn:true 에서 resume 전환 뒤에도 true", () => {
    expect(replReducer(makeState({ bypassOn: true }), { type: "CONVERSATION_CHANGED", why: "resume", entries: RESTORED }).bypassOn).toBe(true);
  });

  it("R3 SET_SESSION_TRUST 에 undefined 면 배지 상태가 비워진다", () => {
    const s = makeState({ sessionTrust: { reach: "owner-only", trust: "live-owner" } });
    expect(replReducer(s, { type: "SET_SESSION_TRUST", trust: undefined }).sessionTrust).toBeUndefined();
  });

  it("A·순서 — 기록 빈 전환의 clear 전환과 서버 값(SET_BYPASS)이 어느 순서로 와도 결과는 서버 값", () => {
    const start = makeState({ bypassOn: false });
    const a = replReducer(replReducer(start, { type: "CONVERSATION_CHANGED", why: "clear", entries: [] }), { type: "SET_BYPASS", bypassOn: true });
    const b = replReducer(replReducer(start, { type: "SET_BYPASS", bypassOn: true }), { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(a.bypassOn).toBe(true);
    expect(b.bypassOn).toBe(true);
  });
});

describe("replReducer — 연결 끊김으로 턴 닫기 (T-188)", () => {
  const ko = cliText("ko").repl;
  const challenge = { command: "c", kind: "bash", toolName: "bash", mode: "write", paths: [] } as never;
  const runningTool = (id = "t1"): ChatEntry => ({ id, type: "tool", toolUseId: id, toolName: "bash", status: "running" });
  const lost = (state: ReplState) => replReducer(state, { type: "CONNECTION_LOST" });
  const unknownLines = (state: ReplState) => state.entries.filter((e) => e.type === "system" && e.text === ko.runConnectionLost);
  const shape = (state: ReplState) =>
    state.entries.map((e) => [e.type, e.type === "tool" ? e.toolUseId : e.text]);

  it("CL-1 받은 데까지의 답을 assistant 줄로 남기고 결과 미상 안내를 경고로 1줄 붙인다", () => {
    const next = lost(makeState({ isRunning: true, currentAssistantText: "부분 답" }));
    expect(next.isRunning).toBe(false);
    expect(next.currentAssistantText).toBe("");
    expect(shape(next)).toEqual([
      ["assistant", "부분 답"],
      ["system", ko.runConnectionLost],
    ]);
    expect(next.entries[1]).toMatchObject({ severity: "warning" });
  });

  it("CL-22 시스템 작업 표시는 끊길 때마다 비우고, 턴 닫기 줄은 끊김 1회에 한 번만 낸다", () => {
    const job = { job: "distill", status: "started" as const };
    // Idle with a system job shown: cleared, and no notice line (nothing waited on).
    const idle = lost(makeState({ systemJobs: [job] }));
    expect(idle.systemJobs).toEqual([]);
    expect(unknownLines(idle)).toHaveLength(0);

    // Running turn + system job: both closed, one notice line.
    const first = lost(makeState({ isRunning: true, currentAssistantText: "답", systemJobs: [job] }));
    expect(first.systemJobs).toEqual([]);
    expect(unknownLines(first)).toHaveLength(1);

    // A repeat (failed reconnect) clears jobs that reappeared but never adds a second turn-close line.
    const repeat = lost({ ...first, systemJobs: [job] });
    expect(repeat.systemJobs).toEqual([]);
    expect(unknownLines(repeat)).toHaveLength(1);
    expect(lost(repeat)).toBe(repeat);
  });

  it("CL-2 결과 없는 도구 줄은 연결 끊김 문구로 닫는다 (run 이 끝났다고 말하지 않는다)", () => {
    const state = makeState({
      isRunning: true,
      entries: [runningTool()],
      activeTools: new Map([["t1", "running"]]),
      activeToolNames: new Map([["t1", "bash"]]),
    });
    const next = lost(state);
    expect(next.entries[0]).toMatchObject({ type: "tool", status: "error", output: ko.toolResultConnectionLost });
    expect(ko.toolResultConnectionLost).not.toBe(ko.toolResultMissing);
    expect(next.activeTools.size).toBe(0);
    expect(next.activeToolNames.size).toBe(0);
  });

  it("CL-3 대기 입력은 보낸 순서대로 사용자 줄이 되고 그 아래 결과 미상 안내 1줄 — 대기 목록은 빈다", () => {
    const next = lost(makeState({ isRunning: true, queuedMessages: ["q1", "q2"] }));
    expect(next.queuedMessages).toEqual([]);
    expect(shape(next)).toEqual([
      ["user", "q1"],
      ["user", "q2"],
      ["system", ko.runConnectionLost],
    ]);
    expect(unknownLines(next)).toHaveLength(1);
  });

  it("CL-4 열려 있던 권한 확인 창을 닫는다", () => {
    const next = lost(makeState({ isRunning: true, modal: { kind: "confirm", requestId: "r1", challenge } }));
    expect(confirmOf(next)).toBeNull();
  });

  it("CL-5 모두 겹치면 [도구 줄][부분 답][대기 입력][결과 미상][끊김 안내] 순서 — 도구·답의 순서는 RUN_END 와 같다", () => {
    const state = makeState({
      isRunning: true,
      currentAssistantText: "부분 답",
      entries: [runningTool()],
      activeTools: new Map([["t1", "running"]]),
      queuedMessages: ["q1", "q2"],
      modal: { kind: "confirm", requestId: "r1", challenge },
    });
    const next = replReducer(lost(state), { type: "SYSTEM_MESSAGE", text: "LOST" });
    expect(shape(next)).toEqual([
      ["tool", "t1"],
      ["assistant", "부분 답"],
      ["user", "q1"],
      ["user", "q2"],
      ["system", ko.runConnectionLost],
      ["system", "LOST"],
    ]);
    expect(shape(next).slice(0, 2)).toEqual(shape(replReducer(state, { type: "RUN_END" })));
  });

  it("CL-6 닫을 것이 없으면 같은 state 를 그대로 돌려준다", () => {
    const state = makeState({ entries: [{ id: "a", type: "assistant", text: "이전 답" }] });
    expect(lost(state)).toBe(state);
  });

  it("CL-7 재연결 실패로 다시 와도 한 번만 닫는다", () => {
    const once = lost(makeState({ isRunning: true, currentAssistantText: "부분 답" }));
    const twice = lost(once);
    expect(twice).toBe(once);
    expect(unknownLines(twice)).toHaveLength(1);
  });

  it("CL-8 토큰·모델 사실과 run 뒤 압축 예약은 그대로 둔다", () => {
    const facts = {
      tokenInput: 10,
      tokenOutput: 20,
      contextOccupied: 3000,
      lastRunModel: "cc-haiku",
      lastRunSubstituted: true,
      compactPending: true,
    };
    expect(lost(makeState({ isRunning: true, ...facts }))).toMatchObject(facts);
  });

  it("CL-9 RUN_END 는 그대로 — 도구 줄은 run 종료 문구, 안내 줄 없음, 대기 입력·권한 창 불변", () => {
    const state = makeState({
      isRunning: true,
      currentAssistantText: "부분 답",
      entries: [runningTool()],
      queuedMessages: ["q1"],
      modal: { kind: "confirm", requestId: "r1", challenge },
    });
    const next = replReducer(state, { type: "RUN_END" });
    expect(next.entries[0]).toMatchObject({ status: "error", output: ko.toolResultMissing });
    expect(next.entries.filter((e) => e.type === "system")).toHaveLength(0);
    expect(next.queuedMessages).toEqual(["q1"]);
    expect(confirmOf(next)).toEqual({ requestId: "r1", challenge });
  });

  it("CL-10 기다리던 압축 경계 줄은 RUN_END 와 같이 정리된다", () => {
    const state = makeState({ isRunning: true, currentAssistantText: "답", compactNoticeAfterRun: "[compact] 요약", contextOccupied: 5000 });
    const next = lost(state);
    const ended = replReducer(state, { type: "RUN_END" });
    expect(next.compactNoticeAfterRun).toBe(ended.compactNoticeAfterRun);
    expect(next.contextOccupied).toBe(ended.contextOccupied);
    expect(shape(next).slice(0, ended.entries.length)).toEqual(shape(ended));
  });

  it("CL-11 닫힌 뒤의 새 run 은 새 턴으로 열리고 옛 대기 문구를 꺼내지 않는다", () => {
    const closed = lost(makeState({ isRunning: true, currentAssistantText: "부분 답", queuedMessages: ["q1", "q2"] }));
    const started = replReducer(closed, { type: "RUN_START" });
    expect(started.isRunning).toBe(true);
    expect(started.entries).toEqual(closed.entries);
    const ended = replReducer(replReducer(started, { type: "CHUNK", fullText: "새 답" }), { type: "RUN_END" });
    expect(ended.isRunning).toBe(false);
    expect(ended.entries.slice(0, closed.entries.length)).toEqual(closed.entries);
    expect(ended.entries.at(-1)).toMatchObject({ type: "assistant", text: "새 답" });
    expect(ended.entries.filter((e) => e.type === "user")).toHaveLength(2);
  });
});

describe("T-191 모델 불일치 차단 뒤 재전송", () => {
  const pending = { savedProfileId: "a", fallbackProfileId: "b", originalMessage: "hello" };

  it("선택이 끝나 pending 이 풀리면 막혔던 메시지를 다시 보낸다", () => {
    expect(mismatchResendMessage(pending, null)).toBe("hello");
  });

  it("pending 이 없거나 그대로면 보내지 않는다", () => {
    expect(mismatchResendMessage(null, null)).toBeNull();
    expect(mismatchResendMessage(null, pending)).toBeNull();
    expect(mismatchResendMessage(pending, pending)).toBeNull();
  });

  it("차단부터 모델 선택까지 사용자 줄은 첫 제출 때 찍힌 1개뿐이다", () => {
    let s = replReducer(makeState(), { type: "ADD_USER_ENTRY", text: "hello" });
    s = replReducer(s, { type: "DEFAULT_MODEL_MISMATCH_BLOCKED", savedProfileId: "a", fallbackProfileId: "b", profiles: [], originalMessage: "hello" });
    s = replReducer(s, { type: "MODEL_SET", profileId: "b", modelDisplay: "b" });
    expect(s.entries.filter((e) => e.type === "user")).toHaveLength(1);
  });
});

describe("T-430 QUEUED_SEND_REJECTED — run 없이 거부된 대기열 줄 닫기", () => {
  const queued = (...texts: string[]) => texts.reduce((s, text) => replReducer(s, { type: "QUEUE_MESSAGE", text }), makeState({ isRunning: true }));
  const userTexts = (s: ReplState) => s.entries.filter((e) => e.type === "user").map((e) => ("text" in e ? e.text : ""));
  const mismatch = (originalMessage: string) => ({ type: "DEFAULT_MODEL_MISMATCH_BLOCKED" as const, savedProfileId: "a", fallbackProfileId: "b", profiles: [], originalMessage });

  it("C1 project-deleted — 대기열에서 빼고 기록 끝에 사용자 줄로 남긴다", () => {
    const s = replReducer(queued("a", "b", "c"), { type: "QUEUED_SEND_REJECTED", text: "b", reason: "project-deleted" });
    expect(s.queuedMessages).toEqual(["a", "c"]);
    expect(s.entries.at(-1)).toMatchObject({ type: "user", text: "b" });
  });

  it("C2 같은 글자가 둘이면 하나만 뺀다", () => {
    const s = replReducer(queued("a", "a"), { type: "QUEUED_SEND_REJECTED", text: "a", reason: "project-deleted" });
    expect(s.queuedMessages).toEqual(["a"]);
  });

  it("C3 대기열에 없는 글자면 아무것도 바뀌지 않는다", () => {
    const before = queued("a");
    const s = replReducer(before, { type: "QUEUED_SEND_REJECTED", text: "z", reason: "project-deleted" });
    expect(s).toBe(before);
    expect(userTexts(s)).toEqual([]);
  });

  it("C4 default-model-mismatch — 대기열에서 지우고 줄을 더하지 않는다", () => {
    const s = replReducer(queued("a"), { type: "QUEUED_SEND_REJECTED", text: "a", reason: "default-model-mismatch" });
    expect(s.queuedMessages).toEqual([]);
    expect(userTexts(s)).toEqual([]);
  });

  it("C5 대기 중인 재선택의 원문과 같으면 lineDropped 를 표시한다", () => {
    let s = replReducer(queued("a"), mismatch("a"));
    s = replReducer(s, { type: "QUEUED_SEND_REJECTED", text: "a", reason: "default-model-mismatch" });
    expect(s.pendingModelMismatch).toEqual({ savedProfileId: "a", fallbackProfileId: "b", originalMessage: "a", lineDropped: true });
  });

  it("C6 원문이 다르거나 재선택이 없으면 lineDropped 를 두지 않는다", () => {
    let s = replReducer(queued("a", "x"), mismatch("x"));
    s = replReducer(s, { type: "QUEUED_SEND_REJECTED", text: "a", reason: "default-model-mismatch" });
    expect(s.pendingModelMismatch).toEqual({ savedProfileId: "a", fallbackProfileId: "b", originalMessage: "x" });

    const none = replReducer(queued("a"), { type: "QUEUED_SEND_REJECTED", text: "a", reason: "default-model-mismatch" });
    expect(none.pendingModelMismatch).toBeNull();
  });

  it("T-465 R1 rpc-error — 대기열에서 빼고 기록 끝에 사용자 줄로 남긴다", () => {
    const s = replReducer(queued("a", "b", "c"), { type: "QUEUED_SEND_REJECTED", text: "b", reason: "rpc-error" });
    expect(s.queuedMessages).toEqual(["a", "c"]);
    expect(s.entries.at(-1)).toMatchObject({ type: "user", text: "b" });
  });

  it("T-465 R2 rpc-error 로 같은 글자가 둘이면 하나만 사용자 줄로 옮긴다", () => {
    const s = replReducer(queued("a", "a"), { type: "QUEUED_SEND_REJECTED", text: "a", reason: "rpc-error" });
    expect(s.queuedMessages).toEqual(["a"]);
    expect(userTexts(s)).toEqual(["a"]);
  });

  it("T-465 R3 rpc-error 로 대기열에 없는 글자면 아무것도 바뀌지 않는다", () => {
    const before = queued("a");
    expect(replReducer(before, { type: "QUEUED_SEND_REJECTED", text: "z", reason: "rpc-error" })).toBe(before);
  });

  it.each(["project-deleted", "rpc-error", "default-model-mismatch"] as const satisfies readonly ChatSendRejection[])(
    "T-465 R4 거부(%s) — default-model-mismatch 만 줄을 지우고 그 밖의 사유는 사용자 줄로 남긴다",
    (reason) => {
      const s = replReducer(queued("a"), { type: "QUEUED_SEND_REJECTED", text: "a", reason });
      expect(s.queuedMessages).toEqual([]);
      expect(userTexts(s)).toEqual(reason === "default-model-mismatch" ? [] : ["a"]);
    },
  );

  it.each(["project-deleted", "default-model-mismatch", "rpc-error"] as const)("C7 거부(%s) 뒤 RUN_START 는 남은 줄만 꺼낸다 — 거부된 글이 다음 run 의 사용자 줄이 되지 않는다", (reason) => {
    let s = replReducer(queued("a", "b"), { type: "QUEUED_SEND_REJECTED", text: "a", reason });
    const usersBefore = userTexts(s);
    s = replReducer(s, { type: "RUN_END" });
    s = replReducer(s, { type: "RUN_START" });
    expect(userTexts(s)).toEqual([...usersBefore, "b"]);
    expect(s.queuedMessages).toEqual([]);
  });
});

describe("replReducer — /project 고르기·삭제 확인 (T-334 §5 K1·K4·K5·K7)", () => {
  const PICK = {
    kind: "pick" as const,
    mode: "delete" as const,
    title: "지울 프로젝트를 고르세요:",
    entries: [{ name: "beta", tier: "active" as const }],
  };
  const CONFIRM = {
    kind: "confirm" as const,
    name: "beta",
    question: { title: "삭제하시겠습니까?", lines: ["보관 폴더로 옮깁니다."], yes: "예", no: "아니오" },
  };

  it("K1·K4 PROJECT_PROMPT_OPEN 동안 입력이 막히고, CLOSE 하면 풀린다", () => {
    const opened = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: PICK });
    expect(projectPromptOf(opened)).toEqual(PICK);
    expect(isInputActive(opened)).toBe(false);
    const closed = replReducer(opened, { type: "PROJECT_PROMPT_CLOSE" });
    expect(projectPromptOf(closed)).toBeNull();
    expect(isInputActive(closed)).toBe(true);
    expect(replReducer(closed, { type: "PROJECT_PROMPT_CLOSE" })).toBe(closed);
  });

  it("K5 고르기 다음 확인은 같은 칸을 바꿔 쓴다 — 둘이 함께 떠 있지 않는다", () => {
    const picked = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: PICK });
    const confirming = replReducer(picked, { type: "PROJECT_PROMPT_OPEN", prompt: CONFIRM });
    expect(projectPromptOf(confirming)).toEqual(CONFIRM);
    expect(isInputActive(confirming)).toBe(false);
  });

  it("K7 다른 피커·권한 질문·오버레이가 키를 쥐고 있으면 열리지 않는다", () => {
    for (const busy of [
      makeState({ modal: { kind: "model-picker" } }),
      makeState({ modal: { kind: "skill-picker", skills: [] } }),
      makeState({ modal: { kind: "session-picker", sessions: [] } }),
      makeState({ modal: { kind: "usage-overlay", model: {} as never } }),
      makeState({ modal: { kind: "confirm", requestId: "x", challenge: { command: "x" } as never } }),
    ]) {
      expect(projectPromptOf(replReducer(busy, { type: "PROJECT_PROMPT_OPEN", prompt: PICK }))).toBeNull();
    }
  });

  it("K7(부가) /project 고르기가 열린 동안 스킬·세션 피커·오버레이는 열리지 않는다 — 다른 피커끼리와 같은 규칙", () => {
    const opened = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: PICK });
    expect(skillPickerOf(replReducer(opened, { type: "SKILL_PICKER_OPEN", skills: [] }))).toBeNull();
    expect(sessionPickerOf(replReducer(opened, { type: "SESSION_PICKER_OPEN", sessions: [] }))).toBeNull();
    expect(usageOverlayOf(replReducer(opened, { type: "USAGE_OVERLAY_OPEN", model: {} as never }))).toBeNull();
  });

  const DRAFT = {
    kind: "skill-draft" as const,
    name: "crawl",
    question: { title: "승인할까요?", lines: ["본문"], yes: "예", no: "아니요", defaultAnswer: false },
  };

  it("T-1173 초안 질문은 같은 칸에 열려 입력을 막고, 다른 피커·권한 질문·오버레이가 있으면 열리지 않는다", () => {
    const opened = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT });
    expect(projectPromptOf(opened)).toEqual(DRAFT);
    expect(isInputActive(opened)).toBe(false);
    for (const busy of [
      makeState({ modal: { kind: "model-picker" } }),
      makeState({ modal: { kind: "skill-picker", skills: [] } }),
      makeState({ modal: { kind: "session-picker", sessions: [] } }),
      makeState({ modal: { kind: "usage-overlay", model: {} as never } }),
      makeState({ modal: { kind: "confirm", requestId: "x", challenge: { command: "x" } as never } }),
    ]) {
      const next = replReducer(busy, { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT });
      expect(next).toBe(busy);
    }
  });

  it("T-1173 초안 질문은 열려 있는 /project 고르기·삭제 확인을 덮지 않는다 — 같은 초안 질문은 다시 연다", () => {
    for (const prompt of [PICK, CONFIRM]) {
      const busy = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt });
      expect(replReducer(busy, { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT })).toBe(busy);
    }
    const asked = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT });
    const again = { ...DRAFT, question: { ...DRAFT.question, lines: ["다시"] } };
    expect(projectPromptOf(replReducer(asked, { type: "PROJECT_PROMPT_OPEN", prompt: again }))).toEqual(again);
  });

  it("K7(부가) 모델 피커가 열리면 /project 고르기는 닫힌다 — 스킬·세션 피커와 같은 규칙", () => {
    const opened = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: PICK });
    const models = replReducer(opened, { type: "MODELS_RECEIVED", models: [], openPicker: true });
    expect(modelPickerOpen(models)).toBe(true);
    expect(projectPromptOf(models)).toBeNull();
  });
});

describe("replReducer — 키를 쥐는 창은 하나 (T-1212 §5 C1~C12)", () => {
  const challenge = { command: "c", kind: "bash", toolName: "bash", mode: "write", paths: [] } as never;
  const ask = (requestId = "r1") => ({ type: "PERMISSION_CHALLENGE" as const, requestId, challenge });
  const SKILLS = [{ name: "a", tier: "active" as const }];
  const SESSIONS = [{ sessionId: "s-a", closedAt: "2026-10-19T00:00:00.000Z", preview: "첫 줄" }];
  const PICK = { kind: "pick" as const, mode: "use" as const, title: "고르세요", entries: [{ name: "beta", tier: "active" as const }] };
  const CONFIRM_Q = { kind: "confirm" as const, name: "beta", question: { title: "삭제?", lines: [], yes: "예", no: "아니오" } };
  const DRAFT = { kind: "skill-draft" as const, name: "crawl", question: { title: "승인?", lines: [], yes: "예", no: "아니요" } };
  const usage = { hint: { keys: [], text: "u" }, chapters: [] };
  const mismatch = {
    type: "DEFAULT_MODEL_MISMATCH_BLOCKED" as const,
    savedProfileId: "a", fallbackProfileId: "b", profiles: [], originalMessage: "m",
  };
  const asking = () => replReducer(makeState(), ask());

  it("C1 모델 피커가 열린 채 승인 요청이 오면 피커가 닫히고 승인 창이 열린다", () => {
    const next = replReducer(makeState({ modal: { kind: "model-picker" } }), ask());
    expect(next.modal?.kind).toBe("confirm");
    expect(modelPickerOpen(next)).toBe(false);
  });

  it("C2 스킬·세션 피커·/project 질문·오버레이가 열린 채 승인 요청이 오면 모두 승인 창으로 바뀐다", () => {
    for (const open of [
      replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills: SKILLS }),
      replReducer(makeState(), { type: "SESSION_PICKER_OPEN", sessions: SESSIONS }),
      replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: PICK }),
      replReducer(makeState(), { type: "USAGE_OVERLAY_OPEN", model: usage }),
    ]) {
      expect(open.modal).not.toBeNull();
      expect(replReducer(open, ask()).modal?.kind).toBe("confirm");
    }
  });

  it("C3 승인 창이 열린 동안 피커·질문·오버레이를 여는 액션은 무시된다", () => {
    const asked = asking();
    for (const action of [
      { type: "SKILL_PICKER_OPEN" as const, skills: SKILLS },
      { type: "SESSION_PICKER_OPEN" as const, sessions: SESSIONS },
      { type: "PROJECT_PROMPT_OPEN" as const, prompt: PICK },
      { type: "USAGE_OVERLAY_OPEN" as const, model: usage },
    ]) {
      expect(replReducer(asked, action)).toBe(asked);
    }
  });

  it("C4 승인 창이 열린 동안 /model 목록이 와도 모델 피커는 열리지 않는다(목록은 받는다)", () => {
    const models = [{ profileId: "p/x", provider: "p", model: "x", isDefault: true }];
    const next = replReducer(asking(), { type: "MODELS_RECEIVED", models, openPicker: true });
    expect(next.modal?.kind).toBe("confirm");
    expect(next.availableModels).toEqual(models);
  });

  it("C5 승인 창이 열린 동안 모델 불일치 차단이 오면 승인 창은 그대로, 불일치는 기록된다", () => {
    const next = replReducer(asking(), mismatch);
    expect(next.modal?.kind).toBe("confirm");
    expect(next.pendingModelMismatch).toMatchObject({ originalMessage: "m" });
  });

  it("C6 새 승인 요청은 열린 승인 창을 바꾼다", () => {
    const next = replReducer(asking(), ask("r2"));
    expect(confirmOf(next)?.requestId).toBe("r2");
  });

  it("C7 스킬 피커가 열린 채 모델 피커가 뜨면(/model·불일치 차단) 스킬 피커를 닫고 연다", () => {
    const open = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills: SKILLS });
    expect(modelPickerOpen(replReducer(open, { type: "MODELS_RECEIVED", models: [], openPicker: true }))).toBe(true);
    expect(modelPickerOpen(replReducer(open, mismatch))).toBe(true);
  });

  it("C8 모델 피커가 열린 동안 스킬·세션 피커는 열리지 않는다", () => {
    const open = makeState({ modal: { kind: "model-picker" } });
    expect(replReducer(open, { type: "SKILL_PICKER_OPEN", skills: SKILLS })).toBe(open);
    expect(replReducer(open, { type: "SESSION_PICKER_OPEN", sessions: SESSIONS })).toBe(open);
  });

  it("C9 같은 종류는 바꿔 쓰고, 초안 질문은 /project 고르기·확인을 덮지 않는다", () => {
    const skill = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills: [] });
    expect(skillPickerOf(replReducer(skill, { type: "SKILL_PICKER_OPEN", skills: SKILLS }))).toEqual(SKILLS);
    const pick = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: PICK });
    expect(projectPromptOf(replReducer(pick, { type: "PROJECT_PROMPT_OPEN", prompt: CONFIRM_Q }))).toEqual(CONFIRM_Q);
    const draft = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT });
    const again = { ...DRAFT, name: "notes" };
    expect(projectPromptOf(replReducer(draft, { type: "PROJECT_PROMPT_OPEN", prompt: again }))).toEqual(again);
    expect(replReducer(pick, { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT })).toBe(pick);
  });

  it("C10 모델 불일치가 남은 채 승인 창을 닫으면(CONFIRM_DISMISS) 모델 피커가 열린다", () => {
    const blocked = replReducer(asking(), mismatch);
    expect(replReducer(blocked, { type: "CONFIRM_DISMISS" }).modal).toEqual({ kind: "model-picker" });
  });

  it("C11 같은 조건에서 PERMISSION_SETTLED·CONNECTION_LOST 도 모델 피커를 연다", () => {
    const blocked = replReducer(asking(), mismatch);
    expect(replReducer(blocked, { type: "PERMISSION_SETTLED", requestId: "r1" }).modal).toEqual({ kind: "model-picker" });
    expect(replReducer(blocked, { type: "CONNECTION_LOST" }).modal).toEqual({ kind: "model-picker" });
  });

  it("C12 불일치가 없으면 승인 창이 닫힌 뒤 아무 창도 없다 — 닫는 액션은 자기 창만 닫는다", () => {
    expect(replReducer(asking(), { type: "CONFIRM_DISMISS" }).modal).toBeNull();
    expect(replReducer(asking(), { type: "PERMISSION_SETTLED", requestId: "r1" }).modal).toBeNull();
    expect(replReducer(asking(), { type: "CONNECTION_LOST" }).modal).toBeNull();
    // 승인 창이 열린 동안 다른 창의 닫기·선택은 승인 창을 건드리지 않는다.
    const asked = asking();
    for (const action of [
      { type: "MODEL_PICKER_CLOSE" as const },
      { type: "SKILL_PICKER_CLOSE" as const },
      { type: "SESSION_PICKER_CLOSE" as const },
      { type: "PROJECT_PROMPT_CLOSE" as const },
      { type: "USAGE_OVERLAY_CLOSE" as const },
      { type: "SKILL_PICKER_PICK" as const, name: "a", tier: "active" as const },
    ]) {
      expect(replReducer(asked, action).modal?.kind).toBe("confirm");
    }
  });

  it("D6 승인 창이 닫은 초안 질문은 승인 창이 닫히면 돌아온다 — 사용자가 연 피커는 돌아오지 않는다", () => {
    const draft = replReducer(makeState(), { type: "PROJECT_PROMPT_OPEN", prompt: DRAFT });
    const asked = replReducer(draft, ask());
    expect(asked.modal?.kind).toBe("confirm");
    expect(projectPromptOf(replReducer(asked, { type: "CONFIRM_DISMISS" }))).toEqual(DRAFT);
    // 새 승인 요청이 앞 요청을 바꿔도 초안 질문은 이어서 남는다.
    expect(projectPromptOf(replReducer(replReducer(asked, ask("r2")), { type: "CONFIRM_DISMISS" }))).toEqual(DRAFT);
    const skill = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills: SKILLS });
    expect(replReducer(replReducer(skill, ask()), { type: "CONFIRM_DISMISS" }).modal).toBeNull();
  });
});

describe("replReducer — 입력창 채움과 스킬 목록의 처음 값 (T-2104)", () => {
  it("R1 INPUT_PREFILL 은 문구를 담고 같은 문구라도 id 를 올린다", () => {
    const first = replReducer(makeState(), { type: "INPUT_PREFILL", text: "/project delete" });
    const second = replReducer(first, { type: "INPUT_PREFILL", text: "/project delete" });
    expect(first.inputPrefill?.text).toBe("/project delete");
    expect(second.inputPrefill).toEqual({ text: "/project delete", id: first.inputPrefill!.id + 1 });
  });

  it("R2 아직 못 받은 스킬 목록과 빈 목록이 구분된다", () => {
    expect(initialState().skillCatalog).toBeUndefined();
    expect(replReducer(initialState(), { type: "SKILL_CATALOG_SET", skills: [] }).skillCatalog).toEqual([]);
  });
});

describe("replReducer — 내장 스킬 행 갱신 (T-2234)", () => {
  const rows = [
    { name: "weather", tier: "active" as const },
    { name: "weather", tier: "builtin" as const, enabled: true },
    { name: "notion", tier: "builtin" as const, enabled: true },
  ];
  const off = { name: "weather", tier: "builtin" as const, enabled: false };
  const open = () => replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills: rows });

  it("T-2234 D1 같은 이름의 내장 행만 갈아 끼운다", () => {
    expect(skillPickerOf(replReducer(open(), { type: "SKILL_PICKER_SWITCHED", skill: off }))).toEqual([rows[0], off, rows[2]]);
  });

  it("T-2234 D2·D3 닫힌 피커는 열지 않고, 없는 내장 이름은 그대로 둔다", () => {
    const closed = makeState();
    expect(replReducer(closed, { type: "SKILL_PICKER_SWITCHED", skill: off })).toBe(closed);
    const opened = replReducer(makeState(), { type: "SKILL_PICKER_OPEN", skills: rows.slice(0, 1) });
    expect(replReducer(opened, { type: "SKILL_PICKER_SWITCHED", skill: off })).toBe(opened);
  });

  it("T-2234 D4 내장 행의 Enter 는 `/이름 ` 을 채운다", () => {
    const picked = replReducer(open(), { type: "SKILL_PICKER_PICK", name: "notion", tier: "builtin" });
    expect(skillPickerOf(picked)).toBeNull();
    expect(picked.inputPrefill?.text).toBe("/notion ");
  });
});

describe("T-2419 pickedModel — 사용자가 고른 모델만", () => {
  const MODELS = [
    { profileId: "a", provider: "p", model: "a-model", isDefault: true },
    { profileId: "b", provider: "p", model: "b-model", isDefault: false },
  ];
  const received = { type: "MODELS_RECEIVED", models: MODELS, openPicker: false } as const;

  it.each([["저장값 있음", "b", "b"], ["저장값 없음", undefined, "a"]] as const)("R1 기본값은 고른 것이 아니다 (%s)", (_name, saved, shown) => {
    const start = initialState(saved);
    expect(start.pickedModel).toBeUndefined();
    const s = replReducer(start, received);
    expect(s.pickedModel).toBeUndefined();
    expect(s.currentModel).toBe(shown);
    expect(s.currentModelDisplay).toBe("a-model");
  });

  it.each(["a", "b"])("R2·R3 고르면 그 모델이고(%s — 기본값과 같아도), 목록이 다시 와도 그대로다", (profileId) => {
    let s = replReducer(initialState("a"), { type: "MODEL_SET", profileId, modelDisplay: `${profileId}-model` });
    expect(s).toMatchObject({ pickedModel: profileId, currentModel: profileId, currentModelDisplay: `${profileId}-model` });
    s = replReducer(s, received);
    expect(s.pickedModel).toBe(profileId);
  });
});

describe("replReducer — 답 뒤의 알림은 run 이 끝난 뒤 (T-2428)", () => {
  const ONE = { type: "SYSTEM_MESSAGE", text: "대체 알림", severity: "warning", afterAnswer: true } as const;
  const TWO = { type: "SYSTEM_MESSAGE", text: "사진 알림", severity: "info", afterAnswer: true } as const;
  const lines = (state: ReplState) => state.entries.map((e) => `${e.type}:${e.type === "tool" ? e.toolUseId : e.text}`);
  const running = (over: Partial<ReplState> = {}) => makeState({ isRunning: true, currentAssistantText: "답", ...over });
  const held = (over: Partial<ReplState> = {}) => [ONE, TWO].reduce<ReplState>(replReducer, running(over));

  it("S1 run 중에는 줄이 되지 않고 온 순서로 기다린다", () => {
    expect(initialState().noticesAfterRun).toEqual([]);
    const next = held();
    expect(next.entries).toEqual([]);
    expect(next.noticesAfterRun).toMatchObject([
      { type: "system", text: "대체 알림", severity: "warning" },
      { type: "system", text: "사진 알림", severity: "info" },
    ]);
  });

  it("S2 RUN_END 는 답 아래에 온 순서로 한 번씩 찍는다", () => {
    const next = replReducer(replReducer(held(), { type: "CHUNK", fullText: "답 끝까지" }), { type: "RUN_END" });
    expect(lines(next)).toEqual(["assistant:답 끝까지", "system:대체 알림", "system:사진 알림"]);
    expect(next.entries.slice(1)).toMatchObject([{ severity: "warning" }, { severity: "info" }]);
    expect(next.noticesAfterRun).toEqual([]);
  });

  it.each([
    ["완료", { type: "RUN_END", end: { face: "done", elapsedMs: 1 } }, []],
    ["실패", { type: "RUN_END", error: "터짐", end: { face: "error", elapsedMs: 1 } }, ["system:[error] 터짐"]],
    ["중단", { type: "RUN_END" }, []],
  ] as const)("S3 %s: 답 → 오류 줄 → 알림 → 압축 줄", (_name, end, error) => {
    const next = replReducer(held({ compactNoticeAfterRun: "[compact] 요약" }), end);
    expect(lines(next)).toEqual(["assistant:답", ...error, "system:대체 알림", "system:사진 알림", "system:[compact] 요약"]);
  });

  it("S4 연결이 끊기면 답 아래, 끊김 줄 위에 찍는다", () => {
    const next = replReducer(held({ compactNoticeAfterRun: "[compact] 요약" }), { type: "CONNECTION_LOST" });
    expect(lines(next)).toEqual([
      "assistant:답", "system:대체 알림", "system:사진 알림", "system:[compact] 요약", `system:${cliText("ko").repl.runConnectionLost}`,
    ]);
    expect(next.noticesAfterRun).toEqual([]);
  });

  it("S5 남은 알림은 다음 run 의 사용자 줄 앞에 한 번 찍힌다", () => {
    const left = replReducer(held({ queuedMessages: ["다음 질문"] }), { type: "FOREIGN_RUN_LEFT" });
    const started = replReducer(left, { type: "RUN_START" });
    expect(lines(started)).toEqual(["system:대체 알림", "system:사진 알림", "user:다음 질문"]);
    expect(started.noticesAfterRun).toEqual([]);
    expect(lines(replReducer(started, { type: "RUN_END" }))).toEqual(lines(started));
  });

  it("S6 대화가 바뀌면 옛 대화의 알림을 버린다", () => {
    const next = replReducer(held(), { type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    expect(next.entries).toEqual([]);
    expect(next.noticesAfterRun).toEqual([]);
  });

  it("S7 run 이 없으면 바로 찍는다", () => {
    const next = replReducer(makeState(), ONE);
    expect(lines(next)).toEqual(["system:대체 알림"]);
    expect(next.noticesAfterRun).toEqual([]);
  });

  it("S8 표시 없는 알림은 run 중에도 바로 찍는다", () => {
    const next = replReducer(running(), { type: "SYSTEM_MESSAGE", text: "m1 실패 → 다음 후보로" });
    expect(lines(next)).toEqual(["system:m1 실패 → 다음 후보로"]);
    expect(next.noticesAfterRun).toEqual([]);
  });
});
