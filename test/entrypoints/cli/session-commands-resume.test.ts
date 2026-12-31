/**
 * CLI `/resume` 흐름 (T-021 D9) — 목록 → picker → 되돌리기 → 화면 복원.
 * 거부 조건(실행·압축)은 채팅 화면 쪽(`slash-actions.test.ts` C-60·C-61)이 RPC 전에 막는다.
 * 여기는 그 뒤: 화면은 서버 응답 **뒤에** 바뀌고, 실패하면 지금 화면을 그대로 둔다.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createSessionCommandHandlers,
  type SessionCommandRequest,
} from "../../../src/entrypoints/cli/session-commands.js";
// The `sessions.history` reader moved to contracts with the other answer readers (T-1242).
import { parseSessionHistoryResponse as parseSessionHistory } from "../../../src/contracts/gateway/command-responses.js";
import { cliText } from "../../../src/adapters/channels/cli/cli-text.js";
import { channelMark, formatClosedAt, type SessionPickerEntry } from "../../../src/adapters/channels/cli/components/SessionPicker.js";
import type { ChatEntry } from "../../../src/adapters/channels/cli/components/ChatLog.js";
import type { ResumeSessionResult } from "../../../src/adapters/channels/cli/ws-repl-client.js";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";

const T = cliText("ko").resume;
const KEY = "project:alpha:cli:main";

const HISTORY = {
  sessions: [
    { sessionId: "s-b", closedAt: "2026-10-19T02:00:00.000Z", preview: "초록-거북-3" },
    { sessionId: "s-a", closedAt: "2026-10-19T01:00:00.000Z", preview: "빨간-여우-7" },
  ],
};

const MESSAGES: TranscriptEntryShape[] = [
  { role: "user", text: "내 표식은 빨간-여우-7 이야", runId: "r1" },
  { role: "tool", toolName: "bash", input: { command: "ls" }, result: "x", runId: "r1" },
  { role: "assistant", text: "기억했어요", runId: "r1" },
];

function setup(options: {
  history?: Record<string, unknown> | Error;
  resume?: ResumeSessionResult | Error;
  tty?: boolean;
} = {}) {
  const log: string[] = [];
  const shown: string[] = [];
  const pickers: SessionPickerEntry[][] = [];
  const restored: ChatEntry[][] = [];
  const request = vi.fn<SessionCommandRequest>(async (method) => {
    log.push(`request:${method}`);
    const reply = options.history ?? HISTORY;
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const resumeSession = vi.fn(async (sessionKey: string, sessionId: string): Promise<ResumeSessionResult> => {
    log.push(`resume:${sessionKey}:${sessionId}`);
    const reply = options.resume ?? { ok: true, messages: MESSAGES, newerLines: 0 };
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const tty = options.tty ?? true;
  const handlers = createSessionCommandHandlers({
    locale: "ko",
    request,
    show: (text) => {
      log.push(`show:${text}`);
      shown.push(text);
    },
    sessionKey: () => KEY,
    requestSkillNew: () => true,
    refreshSkillCatalog: () => {},
    resumeSession,
    ...(tty
      ? {
          showSessionPicker: (sessions: SessionPickerEntry[]) => {
            log.push("picker");
            pickers.push(sessions);
          },
          restoreSession: (entries: ChatEntry[]) => {
            log.push("restore");
            restored.push(entries);
          },
        }
      : {}),
  });
  return { handlers, request, resumeSession, log, shown, pickers, restored };
}

describe("/resume — 목록", () => {
  it("이 세션 키로 sessions.history 를 부르고, 받은 순서(최신순) 그대로 picker 를 연다", async () => {
    const t = setup();
    await t.handlers.resume();
    expect(t.request).toHaveBeenCalledWith("sessions.history", { sessionKey: KEY });
    expect(t.pickers).toEqual([HISTORY.sessions]);
    expect(t.shown).toEqual([]);
    expect(t.resumeSession).not.toHaveBeenCalled();
  });

  it("C-62 이력이 비면 picker 를 열지 않고 안내 1줄", async () => {
    const t = setup({ history: { sessions: [] } });
    await t.handlers.resume();
    expect(t.pickers).toEqual([]);
    expect(t.shown).toEqual([T.empty]);
  });

  it("목록 요청이 실패하면 이유와 함께 1줄, picker 없음", async () => {
    const t = setup({ history: new Error("끊김") });
    await t.handlers.resume();
    expect(t.pickers).toEqual([]);
    expect(t.shown).toEqual([T.historyFailed("끊김")]);
  });

  it("C-67 비 TTY(picker 없음) — 크래시 없이 목록을 텍스트로, picker 는 터미널에서만이라고 알린다", async () => {
    const t = setup({ tty: false });
    await expect(t.handlers.resume()).resolves.toBeUndefined();
    expect(t.shown).toHaveLength(1);
    const lines = t.shown[0]!.split("\n");
    expect(lines[0]).toBe(T.listHeader(2));
    expect(lines[1]).toContain(formatClosedAt(HISTORY.sessions[0]!.closedAt));
    expect(lines[1]).toContain("초록-거북-3");
    expect(lines[2]).toContain("빨간-여우-7");
    expect(lines.at(-1)).toBe(T.pickerNeedsTty);
    expect(t.resumeSession).not.toHaveBeenCalled();
  });

  it("모양이 틀린 항목은 버린다(빈 id·시각 없음·객체 아님), 미리보기가 없으면 빈 문자열", () => {
    expect(
      parseSessionHistory({
        sessions: [
          { sessionId: "ok", closedAt: "2026-10-19T00:00:00.000Z" },
          { sessionId: "", closedAt: "2026-10-19T00:00:00.000Z", preview: "x" },
          { sessionId: "no-time", preview: "x" },
          null,
          "str",
        ],
      }),
    ).toEqual([{ sessionId: "ok", closedAt: "2026-10-19T00:00:00.000Z", preview: "" }]);
    expect(parseSessionHistory({})).toEqual([]);
  });
});

describe("/resume — 고른 뒤", () => {
  it("C-65 성공 — 순서: RPC 응답 → 화면 복원(entries) → 안내 1줄", async () => {
    const t = setup();
    await t.handlers.resumeTo("s-a");
    expect(t.log).toEqual([`resume:${KEY}:s-a`, "restore", `show:${T.restored}`]);
    expect(t.restored).toHaveLength(1);
    expect(t.restored[0]!.map((e) => e.type)).toEqual(["user", "tool", "assistant"]);
    expect(t.restored[0]![1]).toMatchObject({ type: "tool", toolName: "bash", status: "done" });
  });

  it.each<[string, ResumeSessionResult, string]>([
    ["busy", { ok: false, reason: "busy" }, T.busy],
    ["not_found", { ok: false, reason: "not_found" }, T.notFound],
    ["다른 이유", { ok: false, reason: "weird" }, T.failed("weird")],
  ])("C-63 서버 %s — 화면 복원 0회, 이유별 안내 1줄", async (_name, reply, line) => {
    const t = setup({ resume: reply });
    await t.handlers.resumeTo("s-a");
    expect(t.restored).toEqual([]);
    expect(t.log).toEqual([`resume:${KEY}:s-a`, `show:${line}`]);
  });

  it("C-64 RPC 오류(연결 끊김) — 화면 복원 0회, 이유 안내 1줄", async () => {
    const t = setup({ resume: new Error("게이트웨이에 연결되어 있지 않습니다") });
    await t.handlers.resumeTo("s-a");
    expect(t.restored).toEqual([]);
    expect(t.shown).toEqual([T.failed("게이트웨이에 연결되어 있지 않습니다")]);
  });

  it("T-1752 NL-19 더 새 줄 2 — RPC 응답 → 화면 복원 → 안내 줄 → '새 버전 sponge 에서 쓴 줄 2개' 줄, 0 이면 그 줄 없음", async () => {
    const t = setup({ resume: { ok: true, messages: MESSAGES, newerLines: 2 } });
    await t.handlers.resumeTo("s-a");
    expect(t.log).toEqual([
      `resume:${KEY}:s-a`,
      "restore",
      `show:${T.restored}`,
      "show:새 버전 sponge 에서 쓴 줄 2개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다. 이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다.",
    ]);

    const none = setup({ resume: { ok: true, messages: MESSAGES, newerLines: 0 } });
    await none.handlers.resumeTo("s-a");
    expect(none.log).toEqual([`resume:${KEY}:s-a`, "restore", `show:${T.restored}`]);
  });

  it("T-1752 NL-20 RPC 오류면 더 새 줄 안내도 없다", async () => {
    const t = setup({ resume: new Error("끊김") });
    await t.handlers.resumeTo("s-a");
    expect(t.shown).toEqual([T.failed("끊김")]);
  });

  it("T-1115 목록에서 '현재'로 표시된 대화를 고르면 RPC 없이 '이미 이 대화입니다' 안내 1줄", async () => {
    const t = setup({
      history: { sessions: [{ sessionId: "s-cur", closedAt: "2026-11-08T01:00:00.000Z", preview: "지금", current: true }] },
    });
    await t.handlers.resume();
    await t.handlers.resumeTo("s-cur");
    expect(t.resumeSession).not.toHaveBeenCalled();
    expect(t.restored).toEqual([]);
    expect(t.shown.at(-1)).toBe(T.alreadyHere);
    expect(T.alreadyHere).not.toBe(T.notFound);
  });

  it("C-63 거부 안내는 ko·en 모두 서로 다른 세 문구다", () => {
    for (const locale of ["ko", "en"] as const) {
      const r = cliText(locale).resume;
      expect(new Set([r.busy, r.notFound, r.failed("x")]).size).toBe(3);
    }
  });
});

describe("/resume — 채널·지금 표시 (T-942)", () => {
  const MIXED = {
    sessions: [
      { sessionId: "s-tg", closedAt: "2026-11-08T02:00:00.000Z", preview: "텔레그램 대화", channel: "telegram", closed: false },
      { sessionId: "s-cli", closedAt: "2026-11-08T01:00:00.000Z", preview: "CLI 대화", channel: "cli", current: true },
      { sessionId: "s-old", closedAt: "2026-11-07T01:00:00.000Z", preview: "옛 대화" },
    ],
  };

  it("R-06 parseSessionHistory 는 channel·current 를 옮기고, 없는 칸은 만들지 않는다", () => {
    expect(parseSessionHistory(MIXED)).toEqual([
      { sessionId: "s-tg", closedAt: "2026-11-08T02:00:00.000Z", preview: "텔레그램 대화", channel: "telegram" },
      { sessionId: "s-cli", closedAt: "2026-11-08T01:00:00.000Z", preview: "CLI 대화", channel: "cli", current: true },
      { sessionId: "s-old", closedAt: "2026-11-07T01:00:00.000Z", preview: "옛 대화" },
    ]);
  });

  it("R-06 텍스트 목록 — 다른 채널 대화에 [telegram], 지금 대화에 표시, cli·옛 항목에는 채널 표시 없음", async () => {
    const t = setup({ tty: false, history: MIXED });
    await t.handlers.resume();
    const lines = t.shown[0]!.split("\n");
    const picker = cliText("ko").sessionPicker;
    expect(lines[1]).toContain("[telegram]");
    expect(lines[2]).not.toContain("[cli]");
    expect(lines[2]).toContain(picker.current);
    expect(lines[3]).not.toContain("[");
    expect(lines[1]).not.toContain(picker.current);
  });

  it("R-06 channelMark — cli·없음은 빈 문자열, 그 밖은 [채널]", () => {
    expect(channelMark(undefined)).toBe("");
    expect(channelMark("cli")).toBe("");
    expect(channelMark("telegram")).toContain("[telegram]");
  });

  it("R-06 문구 키 — 지금 대화 표시가 ko·en 둘 다 있고 서로 다르다", () => {
    const ko = cliText("ko").sessionPicker.current;
    const en = cliText("en").sessionPicker.current;
    expect(ko.length).toBeGreaterThan(0);
    expect(en.length).toBeGreaterThan(0);
    expect(ko).not.toBe(en);
  });
});
