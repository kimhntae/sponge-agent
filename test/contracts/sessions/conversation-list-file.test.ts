import { describe, expect, it } from "vitest";
import {
  CONVERSATION_LIST_VERSION,
  emptyConversationUsage,
  parseConversationListFile,
  serializeConversationListFile,
  type ConversationItem,
} from "../../../src/contracts/sessions/conversation-list-file.js";

const good = (id: string): ConversationItem => ({
  sessionId: id,
  createdAt: 1,
  updatedAt: 2,
  origin: { channel: "cli", seat: "project:main:cli:main" },
  kind: "owner-direct",
  preview: "p",
  usage: emptyConversationUsage(),
});

describe("conversation-list-file", () => {
  it("형식 맞는 항목만 통과·틀린 항목 버림 (키가 sessionId 와 다르면 버림)", () => {
    const parsed = parseConversationListFile({
      version: 1,
      conversations: {
        a: good("a"),
        b: { ...good("b"), kind: "nope" },
        c: good("not-c"),
        d: { sessionId: "d" },
        e: null,
      },
    });
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!.entries)).toEqual(["a"]);
    expect([...parsed!.rejectedKeys].sort()).toEqual(["b", "c", "d", "e"]);
  });

  it("선택 칸(closedAt·logCutAt·lastRunId·label·tags·pinned) 이 있어도 통과", () => {
    const full: ConversationItem = {
      ...good("a"),
      origin: { channel: "telegram", seat: "project:main:tg:1:topic:3", pinned: true },
      closedAt: 5,
      logCutAt: 4,
      lastRunId: "r",
      label: "l",
      tags: ["t"],
    };
    expect(parseConversationListFile({ version: 1, conversations: { a: full } })?.entries["a"]).toEqual(full);
  });

  it("이 파일이 아닌 값은 null (손상)", () => {
    expect(parseConversationListFile(null)).toBeNull();
    expect(parseConversationListFile([])).toBeNull();
    expect(parseConversationListFile({ version: 1 })).toBeNull();
    expect(parseConversationListFile({ conversations: [] })).toBeNull();
  });

  it("serialize → parse 왕복이 같은 항목, 버전 1", () => {
    const entries = { a: good("a"), b: good("b") };
    const raw = serializeConversationListFile(entries);
    expect(raw).toMatchObject({ version: CONVERSATION_LIST_VERSION });
    expect(CONVERSATION_LIST_VERSION).toBe(1);
    expect(parseConversationListFile(JSON.parse(JSON.stringify(raw)))).toEqual({ entries, rejectedKeys: [] });
  });
});

describe("conversation-list-file — 판 (T-1542)", () => {
  it("T-1542 판 없는 파일·판 1 은 지금처럼 읽고, 더 높은 판은 newer 로 항목 없이", () => {
    const conversations = { s1: good("s1") };
    expect(parseConversationListFile({ conversations })?.entries).toEqual(conversations);
    expect(parseConversationListFile({ version: CONVERSATION_LIST_VERSION, conversations })?.newer).toBeUndefined();
    const newer = parseConversationListFile({ version: CONVERSATION_LIST_VERSION + 1, conversations });
    expect(newer).toEqual({
      entries: {},
      rejectedKeys: [],
      newer: { kind: "version", found: CONVERSATION_LIST_VERSION + 1, known: CONVERSATION_LIST_VERSION },
    });
  });
});

describe("conversation-list-file — 모르는 최상위 칸 (T-1628)", () => {
  it("T-1628 판이 정수가 아니거나 1 이하면 지금처럼 항목을 읽는다", () => {
    const conversations = { s1: good("s1") };
    for (const version of [0, 1.5, "2"]) {
      expect(parseConversationListFile({ version, conversations })).toEqual({ entries: conversations, rejectedKeys: [] });
    }
  });

  it("T-1628 항목·usage 안의 모르는 칸은 newer 가 아니고 그대로 보존한다", () => {
    const item = { ...good("s1"), futureField: 1, usage: { ...emptyConversationUsage(), futureUsage: 2 } };
    const parsed = parseConversationListFile({ version: 1, conversations: { s1: item } });
    expect(parsed?.newer).toBeUndefined();
    expect(parsed?.entries["s1"]).toEqual(item);
  });

  it("T-1628 모르는 최상위 칸은 newer(fields) — 아는 대화와 틀린 항목은 지금처럼 가른다", () => {
    expect(
      parseConversationListFile({
        version: 1,
        conversations: { s1: good("s1"), bad: { sessionId: "x" } },
        futureField: 1,
      }),
    ).toEqual({
      entries: { s1: good("s1") },
      rejectedKeys: ["bad"],
      newer: { kind: "fields", paths: ["/futureField"] },
    });
    const noVersion = parseConversationListFile({ conversations: { s1: good("s1") }, futureField: 1 });
    expect(noVersion?.entries).toEqual({ s1: good("s1") });
    expect(noVersion?.newer?.kind).toBe("fields");
  });

  it("T-1628 높은 판에 모르는 칸이 더해져도 판이 이긴다 — 항목 없이", () => {
    const parsed = parseConversationListFile({
      version: CONVERSATION_LIST_VERSION + 1,
      conversations: { s1: good("s1") },
      futureField: 1,
    });
    expect(parsed).toEqual({
      entries: {},
      rejectedKeys: [],
      newer: { kind: "version", found: CONVERSATION_LIST_VERSION + 1, known: CONVERSATION_LIST_VERSION },
    });
  });

  it("T-1628 모르는 칸이 있어도 봉투가 틀리면 손상(null)", () => {
    expect(parseConversationListFile({ conversations: [], futureField: 1 })).toBeNull();
    expect(parseConversationListFile({ conversations: "x", futureField: 1 })).toBeNull();
    expect(parseConversationListFile({ futureField: 1 })).toBeNull();
  });

  it("T-1628 직렬화는 아는 두 칸만 쓴다", () => {
    const parsed = parseConversationListFile({ version: 1, conversations: { s1: good("s1") }, futureField: 1 });
    expect(Object.keys(serializeConversationListFile(parsed!.entries) as object)).toEqual(["version", "conversations"]);
  });
});

describe("conversation-list-file — 맞지 않는 항목은 파일에 남는다 (T-1627)", () => {
  it("T-1627 CLF-KEEP-1 맞지 않는 항목(모르는 kind·키 불일치·깨진 값)은 kept 에 원문 그대로, entries 에는 없다", () => {
    const conversations = {
      a: good("a"),
      b: { ...good("b"), kind: "future-kind" },
      c: good("not-c"),
      d: { sessionId: "d" },
    };
    const parsed = parseConversationListFile({ version: 1, conversations });
    expect(Object.keys(parsed!.entries)).toEqual(["a"]);
    expect(parsed!.kept).toStrictEqual({ b: conversations.b, c: conversations.c, d: conversations.d });
  });

  it("T-1627 CLF-KEEP-2 맞는 항목뿐이면 kept 가 없다", () => {
    expect(parseConversationListFile({ version: 1, conversations: { a: good("a") } })).not.toHaveProperty("kept");
  });

  it("T-1627 CLF-KEEP-3 serialize(entries, kept) → parse 왕복이 같은 entries·kept", () => {
    const kept = { b: { ...good("b"), kind: "future-kind" }, x: { sessionId: 5 } };
    const entries = { a: good("a") };
    const raw = JSON.parse(JSON.stringify(serializeConversationListFile(entries, kept)));
    const parsed = parseConversationListFile(raw);
    expect(parsed!.entries).toEqual(entries);
    expect(parsed!.kept).toStrictEqual(kept);
  });

  it("T-1627 CLF-KEEP-4 같은 키가 둘 다 있으면 이 빌드의 항목이 쓰인다", () => {
    const raw = serializeConversationListFile({ a: good("a") }, { a: { sessionId: 5 } }) as {
      conversations: Record<string, unknown>;
    };
    expect(raw.conversations["a"]).toEqual(good("a"));
  });
});
