/**
 * T-1228 — `CONVERSATION_CHANGED` 하나가 모든 대화 전환(내 `/clear`·`/resume`·`/project` 전환·첫 접속·다른 창)의
 * 화면 전이다. 사건과 무관하게 같은 필드를 비우고, 열린 창을 닫고, 토큰 합계를 지운다. 대화별 표시는
 * `indicators` 에 실린 것만 바꾼다(T-1213 — 나머지는 서버 답이 정한다).
 */
import { describe, it, expect } from "vitest";
import {
  createReplReducer,
  initialState,
  type ReplState,
} from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { ChatEntry } from "../../../../../src/adapters/channels/cli/components/ChatLog.js";
import type { ConversationChange } from "../../../../../src/adapters/channels/cli/ws-repl-client.js";

const reduce = createReplReducer(cliText("ko").repl);
const WHYS: ConversationChange[] = ["clear", "resume", "switch", "reconnect", "elsewhere"];
const LINES: ChatEntry[] = [{ id: "r-0", type: "user", text: "새 대화" }];

/** A screen in the middle of things on the old conversation. */
function busy(overrides: Partial<ReplState> = {}): ReplState {
  return {
    ...initialState("p1"),
    entries: [{ id: "old", type: "assistant", text: "옛 대화" }],
    currentAssistantText: "흐르는 중",
    settledAssistantLength: 3,
    thinkingText: "생각",
    queuedMessages: ["대기"],
    heldMessages: ["보류"],
    isCompacting: true,
    compactPending: true,
    compactNoticeAfterRun: "경계",
    tokenInput: 1200,
    tokenOutput: 340,
    contextOccupied: 9000,
    lastRunModel: "m",
    lastRunSubstituted: true,
    bypassOn: true,
    sessionTrust: { reach: "owner-only", trust: "live-owner" },
    telegramBound: true,
    ...overrides,
  };
}

const MODALS: ReplState["modal"][] = [
  { kind: "confirm", requestId: "q1", challenge: { toolName: "bash" } as never },
  { kind: "session-picker", sessions: [] },
  { kind: "usage-overlay", model: {} as never },
  { kind: "skill-picker", skills: [] },
  { kind: "model-picker" },
  { kind: "project-prompt", prompt: { kind: "pick", mode: "use", title: "t", entries: [] } },
];

describe("CONVERSATION_CHANGED (T-1228)", () => {
  it.each(MODALS.map((m) => [m!.kind, m] as const))("C-5 %s 창이 열려 있어도 전환 뒤 modal 은 null", (_kind, modal) => {
    for (const why of WHYS) {
      const next = reduce(busy({ modal }), { type: "CONVERSATION_CHANGED", why, entries: [] });
      expect(next.modal).toBeNull();
    }
  });

  it("T-1295 대화가 바뀌면 모델 불일치 대기도 비운다 — 사건 5종 모두", () => {
    const pendingModelMismatch = { savedProfileId: "a", fallbackProfileId: "b", originalMessage: "옛 메시지" };
    for (const why of WHYS) {
      const next = reduce(busy({ pendingModelMismatch, modal: { kind: "model-picker" } }), { type: "CONVERSATION_CHANGED", why, entries: [] });
      expect(next.pendingModelMismatch).toBeNull();
      expect(next.modal).toBeNull();
    }
  });

  it("C-6 옛 대화의 사실을 한 목록대로 비운다 — 사건 5종의 결과가 같다", () => {
    const results = WHYS.map((why) => reduce(busy(), { type: "CONVERSATION_CHANGED", why, entries: LINES }));
    for (const next of results) {
      expect(next.entries).toEqual(LINES);
      expect(next).toMatchObject({
        currentAssistantText: "",
        settledAssistantLength: 0,
        thinkingText: null,
        queuedMessages: [],
        heldMessages: [],
        isCompacting: false,
        compactPending: false,
        compactNoticeAfterRun: null,
        tokenInput: null,
        tokenOutput: null,
        contextOccupied: null,
        lastRunModel: undefined,
        lastRunSubstituted: false,
        modal: null,
      });
    }
    for (const next of results.slice(1)) expect(next).toEqual(results[0]);
  });

  it("C-7 indicators 가 없으면 bypass·신뢰·텔레그램 표시는 그대로다", () => {
    const start = busy();
    const next = reduce(start, { type: "CONVERSATION_CHANGED", why: "switch", entries: [] });
    expect(next.bypassOn).toBe(true);
    expect(next.sessionTrust).toEqual(start.sessionTrust);
    expect(next.telegramBound).toBe(true);
  });

  it("C-8 indicators 는 실린 값만 적용한다", () => {
    const off = reduce(busy(), { type: "CONVERSATION_CHANGED", why: "elsewhere", entries: [], indicators: { bypassOn: false } });
    expect(off.bypassOn).toBe(false);
    expect(off.telegramBound).toBe(true);
    expect(off.sessionTrust).toEqual(busy().sessionTrust);

    const all = reduce(busy({ bypassOn: false, telegramBound: false }), {
      type: "CONVERSATION_CHANGED",
      why: "switch",
      entries: [],
      indicators: { bypassOn: true, sessionTrust: undefined, telegramBound: true },
    });
    expect(all.bypassOn).toBe(true);
    expect(all.sessionTrust).toBeUndefined();
    expect(all.telegramBound).toBe(true);
  });

  it("K6 (T-2190) 첫 접속(join)은 이미 있는 줄 뒤에 붙이고, 나머지는 다른 전환과 같게 비운다", () => {
    const start = busy();
    const switched = reduce(start, { type: "CONVERSATION_CHANGED", why: "switch", entries: LINES });
    const joined = reduce(start, { type: "CONVERSATION_CHANGED", why: "join", entries: LINES });
    expect(joined).toEqual({ ...switched, entries: [...start.entries, ...LINES] });
    expect(reduce(start, { type: "CONVERSATION_CHANGED", why: "join", entries: [] }).entries).toEqual(start.entries);
  });
});

describe("T-2419 고른 모델은 대화를 바꿔도 이어진다", () => {
  it.each([...WHYS, "join"] as const)("R4 %s", (why) => {
    const picked = reduce(initialState("a"), { type: "MODEL_SET", profileId: "b", modelDisplay: "b" });
    expect(reduce(picked, { type: "CONVERSATION_CHANGED", why, entries: LINES }).pickedModel).toBe("b");
    expect(reduce(initialState("a"), { type: "CONVERSATION_CHANGED", why, entries: LINES }).pickedModel).toBeUndefined();
  });
});
