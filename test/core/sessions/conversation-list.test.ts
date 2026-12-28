import { describe, expect, it } from "vitest";
import {
  PREVIEW_MAX_CHARS,
  conversationPreview,
  conversationsForSeat,
  decideEnter,
  isPreviewKnown,
  latestAttachable,
  leaveConversation,
  newConversation,
  previewOf,
  reopened,
  type ConversationList,
} from "../../../src/core/sessions/conversation-list.js";
import type { ConversationItem, ConversationKind } from "../../../src/contracts/sessions/conversation-list-file.js";
import { markForwarded } from "../../../src/core/sessions/forwarded-message.js";
import { renderProjectKickoff } from "../../../src/core/projects/kickoff.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const CLI = "project:main:cli:main";
const TG = "project:main:tg:42";
const TOPIC = "project:main:tg:42:topic:377";
const GROUP = "project:main:tg:-100";

function item(
  id: string,
  updatedAt: number,
  over: { kind?: ConversationKind; seat?: string; pinned?: boolean; closedAt?: number; runs?: number; preview?: string } = {},
): ConversationItem {
  const base = newConversation({
    sessionId: id,
    seat: over.seat ?? CLI,
    channel: "cli",
    kind: over.kind ?? "owner-direct",
    pinned: over.pinned ?? false,
    now: updatedAt,
  });
  return {
    ...base,
    preview: over.preview ?? `p-${id}`,
    ...(over.closedAt !== undefined ? { closedAt: over.closedAt } : {}),
    usage: { ...base.usage, totalRuns: over.runs ?? 1 },
  };
}

const listOf = (...items: ConversationItem[]): ConversationList => Object.fromEntries(items.map((i) => [i.sessionId, i]));
const OWNER = { kind: "owner-direct" as const, pinned: false, follow: true };

describe("conversation-list — 후보·붙기 (decideEnter)", () => {
  it("C-01 본인 대화 2개 중 새 자리는 더 최근(t2) 대화에 붙는다", () => {
    const list = listOf(item("a", 1), item("b", 2));
    expect(decideEnter(undefined, list, OWNER)).toEqual({ action: "attach", sessionId: "b" });
  });

  it("C-02 가장 최근이 third-party 이면 그다음 owner-direct 에 붙는다", () => {
    const list = listOf(item("own", 1), item("grp", 5, { kind: "third-party", seat: GROUP }));
    expect(decideEnter(undefined, list, OWNER)).toEqual({ action: "attach", sessionId: "own" });
  });

  it("C-03 토픽 자리에서 시작한 최근 본인 대화도 후보다 — 새 비고정 자리는 토픽 대화에 붙는다 (T-1107)", () => {
    const list = listOf(item("own", 1), item("topic", 5, { seat: TOPIC, pinned: true }));
    expect(latestAttachable(list)?.sessionId).toBe("topic");
    expect(decideEnter(undefined, list, OWNER)).toEqual({ action: "attach", sessionId: "topic" });
  });

  it("C-04 closedAt 있음 / totalRuns 0 인 대화는 후보가 아니다", () => {
    expect(latestAttachable(listOf(item("closed", 5, { closedAt: 6 })))).toBeUndefined();
    expect(latestAttachable(listOf(item("empty", 5, { runs: 0 })))).toBeUndefined();
    expect(decideEnter(undefined, listOf(item("closed", 5, { closedAt: 6 }), item("empty", 7, { runs: 0 })), OWNER)).toEqual({
      action: "new",
    });
  });

  it("C-04b preview 가 비어도 totalRuns > 0 이면 후보다 (D25)", () => {
    const list = listOf(item("migrated", 5, { preview: "" }));
    expect(latestAttachable(list)?.sessionId).toBe("migrated");
  });

  it("C-05 토픽 자리는 후보가 있어도 새 대화", () => {
    const list = listOf(item("own", 5));
    expect(decideEnter(undefined, list, { kind: "owner-direct", pinned: true, follow: true })).toEqual({ action: "new" });
  });

  it("C-06 후보 없음 → 새 대화, newConversation 은 종류·origin 을 그대로 담는다", () => {
    expect(decideEnter(undefined, {}, OWNER)).toEqual({ action: "new" });
    const created = newConversation({ sessionId: "n", seat: TG, channel: "telegram", kind: "owner-direct", pinned: false, now: 9 });
    expect(created).toMatchObject({ kind: "owner-direct", origin: { seat: TG, channel: "telegram" }, preview: "", createdAt: 9, updatedAt: 9 });
    expect(created.origin.pinned).toBeUndefined();
    expect(created.closedAt).toBeUndefined();
    expect(created.logCutAt).toBeUndefined();
  });

  it("C-07 follow · 후보 최근 ≠ 지금 · 후보 updatedAt > seenAt → 옮긴다", () => {
    const list = listOf(item("mine", 1), item("newer", 10));
    expect(decideEnter({ sessionId: "mine", seenAt: 5 }, list, OWNER)).toEqual({ action: "attach", sessionId: "newer" });
  });

  it("C-08 후보 updatedAt ≤ seenAt 이면 옮기지 않는다 (/resume 으로 고른 옛 대화 유지)", () => {
    const list = listOf(item("old", 1), item("newer", 10));
    expect(decideEnter({ sessionId: "old", seenAt: 10 }, list, OWNER)).toEqual({ action: "keep" });
    expect(decideEnter({ sessionId: "old", seenAt: 11 }, list, OWNER)).toEqual({ action: "keep" });
  });

  it("C-09 follow: false (CLI 재연결) → 포인터 불변", () => {
    const list = listOf(item("mine", 1), item("newer", 10));
    expect(decideEnter({ sessionId: "mine", seenAt: 0 }, list, { ...OWNER, follow: false })).toEqual({ action: "keep" });
  });

  it("C-10 PM-15 cron·제3자 자리는 본인 대화에 붙지 않는다", () => {
    const list = listOf(item("own", 5));
    for (const kind of ["cron", "third-party", "subagent"] as const) {
      expect(decideEnter(undefined, list, { kind, pinned: false, follow: true })).toEqual({ action: "new" });
      expect(decideEnter({ sessionId: "x", seenAt: 0 }, list, { kind, pinned: false, follow: true })).toEqual({ action: "keep" });
    }
  });

  it("C-11 같은 입력으로 두 번 → 같은 결정 (updatedAt 동률은 작은 id)", () => {
    const list = listOf(item("b", 5), item("a", 5));
    const first = decideEnter(undefined, list, OWNER);
    expect(first).toEqual({ action: "attach", sessionId: "a" });
    expect(decideEnter(undefined, list, OWNER)).toEqual(first);
  });

  it("후보에는 third-party·cron·subagent·닫힘·턴 0 대화가 하나도 없고, 토픽 대화는 있다 (T-1107)", () => {
    const list = listOf(
      item("t", 9, { kind: "third-party", seat: GROUP }),
      item("c", 8, { kind: "cron" }),
      item("s", 7, { kind: "subagent" }),
      item("p", 6, { seat: TOPIC, pinned: true }),
      item("x", 5, { closedAt: 5 }),
      item("z", 4, { runs: 0 }),
    );
    expect(latestAttachable(list)?.sessionId).toBe("p");
    const { p: _topic, ...rest } = list;
    expect(latestAttachable(rest)).toBeUndefined();
  });

  it("C-13 seenAt 이 있는 자리는 지금 대화에 턴이 있어도 더 최근 후보로 옮긴다", () => {
    const list = listOf(item("mine", 1, { runs: 3 }), item("newer", 10));
    expect(decideEnter({ sessionId: "mine", seenAt: 5 }, list, OWNER)).toEqual({ action: "attach", sessionId: "newer" });
  });

  it("C-14 토픽(고정) 자리는 더 최근 토픽 대화 후보가 있어도 옮기지 않는다", () => {
    const list = listOf(item("mine", 1, { seat: TOPIC, pinned: true }), item("other-topic", 10, { seat: `${TOPIC}0`, pinned: true }));
    const pinned = { kind: "owner-direct" as const, pinned: true, follow: true };
    expect(decideEnter({ sessionId: "mine", seenAt: 0 }, list, pinned)).toEqual({ action: "keep" });
    expect(decideEnter({ sessionId: "mine" }, list, pinned)).toEqual({ action: "keep" });
  });

  it("C-16 seenAt 이 빈 옛 자리는 지금 대화에 턴이 있으면 처음 한 번 옮기지 않는다 (T-1107)", () => {
    const list = listOf(item("mine", 1), item("topic", 10, { seat: TOPIC, pinned: true }));
    expect(decideEnter({ sessionId: "mine" }, list, OWNER)).toEqual({ action: "keep" });
  });

  it("C-17 seenAt 이 빈 옛 자리라도 지금 대화에 턴이 없으면 옮긴다", () => {
    const list = listOf(item("mine", 1, { runs: 0 }), item("newer", 10));
    expect(decideEnter({ sessionId: "mine" }, list, OWNER)).toEqual({ action: "attach", sessionId: "newer" });
  });

  it("C-18 seenAt 이 빈 옛 자리의 지금 대화가 목록에 없으면 옮긴다", () => {
    const list = listOf(item("newer", 10));
    expect(decideEnter({ sessionId: "gone" }, list, OWNER)).toEqual({ action: "attach", sessionId: "newer" });
  });

  it("C-19 seenAt 이 빈 자리도 follow: false 면 포인터 불변", () => {
    const list = listOf(item("mine", 1, { runs: 0 }), item("newer", 10));
    expect(decideEnter({ sessionId: "mine" }, list, { ...OWNER, follow: false })).toEqual({ action: "keep" });
  });
});

describe("conversation-list — 닫힘 (leaveConversation · reopened)", () => {
  it("X-01 다른 자리가 보는 대화는 떠나도 닫히지 않는다", () => {
    const list = listOf(item("c", 1));
    expect(leaveConversation(list, "c", true, 99)["c"]?.closedAt).toBeUndefined();
  });

  it("X-02 아무도 안 보고 턴이 있으면 closedAt = 지금", () => {
    expect(leaveConversation(listOf(item("c", 1)), "c", false, 99)["c"]?.closedAt).toBe(99);
  });

  it("X-03 턴이 없으면 항목을 지운다", () => {
    expect(leaveConversation(listOf(item("c", 1, { runs: 0 })), "c", false, 99)["c"]).toBeUndefined();
  });

  it("X-04 되살리면 closedAt 이 지워지고, 열린 항목은 그대로 같은 객체", () => {
    const closed = item("c", 1, { closedAt: 5 });
    expect(reopened(closed).closedAt).toBeUndefined();
    expect("closedAt" in reopened(closed)).toBe(false);
    const open = item("o", 1);
    expect(reopened(open)).toBe(open);
  });

  it("입력 목록을 바꾸지 않는다", () => {
    const list = listOf(item("c", 1), item("d", 2, { runs: 0 }));
    const snapshot = structuredClone(list);
    leaveConversation(list, "c", false, 9);
    leaveConversation(list, "d", false, 9);
    expect(list).toEqual(snapshot);
  });
});

describe("conversation-list — /resume 목록 범위 (conversationsForSeat)", () => {
  const list = listOf(
    item("own-cli", 3),
    item("own-tg", 4, { seat: TG }),
    item("grp", 5, { kind: "third-party", seat: GROUP }),
    item("cron", 6, { kind: "cron", seat: "project:main:cron:job" }),
  );

  it("R-01 본인 자리는 본인 대화 전부를 최신순으로 (채널 무관)", () => {
    expect(conversationsForSeat(list, { key: CLI, kind: "owner-direct", currentId: "own-cli" }).map((i) => i.sessionId)).toEqual([
      "own-tg",
      "own-cli",
    ]);
  });

  it("PM-16 제3자 자리는 본인 대화 목록·되돌아가기를 받지 않는다 — 자기가 시작한 대화만", () => {
    const rows = conversationsForSeat(list, { key: GROUP, kind: "third-party", currentId: "grp" });
    expect(rows.map((i) => i.sessionId)).toEqual(["grp"]);
    expect(rows.some((i) => i.kind === "owner-direct")).toBe(false);
  });
});

describe("conversation-list — preview (옛 closed-sessions 에서 옮김)", () => {
  it("previewOf — 첫 줄만 · 80자 초과는 잘림 · 정확히 80자는 그대로 · 공백뿐이면 빈 값", () => {
    expect(previewOf("첫 줄\n둘째 줄")).toBe("첫 줄");
    expect(previewOf("\n  \n  실제 첫 줄  \n다음")).toBe("실제 첫 줄");
    const long = "가".repeat(PREVIEW_MAX_CHARS + 20);
    expect(previewOf(long).length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
    const exact = "x".repeat(PREVIEW_MAX_CHARS);
    expect(previewOf(exact)).toBe(exact);
    expect(previewOf("   \n\t ")).toBe("");
    expect(previewOf(undefined)).toBe("");
  });

  it("conversationPreview — 압축 seed 의 고정 문구가 아니라 사용자가 친 첫 줄", () => {
    const entries = [
      { role: "user", text: "Continuing from the compact summary", runId: "compact-1" },
      { role: "assistant", text: "요약 내용", runId: "compact-1" },
      { role: "user", text: "그다음 질문", runId: "run-2" },
    ];
    expect(conversationPreview(entries)).toBe("그다음 질문");
    expect(conversationPreview(entries.slice(0, 2))).toBe("요약 내용");
    expect(conversationPreview([])).toBe("");
  });
});

describe("conversation-list — 새 프로젝트의 시작 지시문은 미리보기가 아니다 (T-2176)", () => {
  const kickoffOf = (name: string): string => renderProjectKickoff(realPrompts().projectKickoff, name);
  const kickoff = { role: "user", text: kickoffOf("crawl"), runId: "run-1" };
  const draft = { role: "assistant", text: "초안입니다", runId: "run-1" };
  const typed = { role: "user", text: "크롤러 만들어 줘", runId: "run-2" };
  const seed = [
    { role: "user", text: "Continuing from the compact summary", runId: "compact-1" },
    { role: "assistant", text: "요약 내용", runId: "compact-1" },
  ];

  it("L-1 시작 지시문 뒤에 사용자가 친 첫 글을 보인다", () => {
    expect(conversationPreview([kickoff, draft, typed])).toBe("크롤러 만들어 줘");
  });

  it("L-2 시작 지시문과 초안 답뿐이면 빈 값이다 — 초안을 요약으로 보이지 않는다", () => {
    expect(conversationPreview([kickoff, draft])).toBe("");
  });

  it("L-3 압축 요약과 시작 지시문뿐이면 요약을 보인다", () => {
    expect(conversationPreview([...seed, kickoff, draft])).toBe("요약 내용");
  });

  it("L-4 압축 요약과 시작 지시문 뒤의 사용자 글이 요약보다 먼저다", () => {
    expect(conversationPreview([...seed, kickoff, draft, { role: "user", text: "그다음 질문", runId: "run-2" }])).toBe("그다음 질문");
  });

  it("L-5 `[sponge]` 로 시작해도 사용자가 친 글은 그대로 보인다", () => {
    expect(conversationPreview([{ role: "user", text: "[sponge] 이게 뭐야?", runId: "run-1" }])).toBe("[sponge] 이게 뭐야?");
  });

  it("L-6 시작 지시문보다 먼저 친 글이 있으면 그 글이다", () => {
    expect(conversationPreview([{ ...typed, runId: "run-0" }, kickoff, draft])).toBe("크롤러 만들어 줘");
  });

  it("L-7 isPreviewKnown — 빈 값과 (잘린) 시작 지시문은 아직 모르는 값이다", () => {
    expect(isPreviewKnown("")).toBe(false);
    expect(isPreviewKnown(previewOf(kickoffOf("crawl")))).toBe(false);
    expect(isPreviewKnown(previewOf(kickoffOf("긴".repeat(100))))).toBe(false);
    expect(isPreviewKnown("크롤러 만들어 줘")).toBe(true);
  });
});

describe("conversation-list — 전달된 글의 미리보기는 표시가 아니라 글의 첫 줄이다 (T-2256)", () => {
  const forwarded = (text: string, runId = "run-1") => ({ role: "user", text: markForwarded(text), runId });

  it.each([
    ["장보기 목록\n우유", "장보기 목록"],
    ["[사진 1장]", "[사진 1장]"],
  ])("첫 글이 전달된 글 %j", (text, preview) => {
    expect(conversationPreview([forwarded(text)])).toBe(preview);
  });

  it("직접 친 인용은 떼지 않는다", () => {
    expect(conversationPreview([{ role: "user", text: "> 인용한 줄", runId: "run-1" }])).toBe("> 인용한 줄");
  });

  it("직접 친 글이 먼저면 그 글이다", () => {
    expect(conversationPreview([{ role: "user", text: "내 글", runId: "run-1" }, forwarded("남의 글", "run-2")])).toBe("내 글");
  });

  it("압축 요약과 시작 지시문 뒤의 전달된 글도 글의 첫 줄이다", () => {
    const seed = [
      { role: "user", text: "Continuing from the compact summary", runId: "compact-1" },
      { role: "assistant", text: "요약 내용", runId: "compact-1" },
      { role: "user", text: renderProjectKickoff(realPrompts().projectKickoff, "crawl"), runId: "run-1" },
    ];
    expect(conversationPreview([...seed, forwarded("남의 글", "run-2")])).toBe("남의 글");
  });
});
