/**
 * T-1282 — 두 번째 이후 시도가 시작되면(attempt.start, attempt>1) 앞 시도의 답 초안 메시지만 치운다.
 * 도구 앞에서 확정된 글·도구 상태 메시지·failover 알림·새 답은 남는다.
 */
import { describe, it, expect, vi } from "vitest";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

function makeRenderer() {
  let nextId = 100;
  const api = {
    sendMessage: vi.fn().mockImplementation(async () => ({ message_id: nextId++ })),
    editMessageText: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger: logger as never,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
  });
  return { api, renderer, logger };
}
type Api = ReturnType<typeof makeRenderer>["api"];

const target: RunTarget = { chatId: 7, topicId: undefined, incomingMessageId: 1, sessionKey: "k-7", showToolArgs: false };

const event = (runId: string, stream: string, data?: unknown) =>
  ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;
const failoverNotice = (runId: string) =>
  event(runId, "notice", { kind: "failover", message: "m1 실패(timeout) → 다음 후보로" });
const attemptStart = (runId: string, attempt: number) =>
  event(runId, "lifecycle", { phase: "attempt.start", attempt, model: `m${attempt}` });

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sent messages in send order: the id each send got, and the text it was sent with. */
async function sentMessages(api: Api): Promise<{ id: number; text: string }[]> {
  return Promise.all(
    api.sendMessage.mock.calls.map(async ([, text], i) => ({
      id: ((await api.sendMessage.mock.results[i]!.value) as { message_id: number }).message_id,
      text: String(text),
    })),
  );
}
const deletedIds = (api: Api) => api.deleteMessage.mock.calls.map(([, id]) => id as number);
const allTexts = (api: Api) => [
  ...api.sendMessage.mock.calls.map(([, text]) => String(text)),
  ...api.editMessageText.mock.calls.map(([, , text]) => String(text)),
];
const discardWarnings = (logger: ReturnType<typeof makeRenderer>["logger"]) =>
  logger.warn.mock.calls.filter(([name]) => name === "telegram.stream.discard_failed");

describe("TelegramRunRenderer — failover 초안 비우기 (T-1282)", () => {
  it("T-1282 attempt.start attempt=1 은 초안을 지우지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(attemptStart("r", 1));
    renderer.handleEvent(event("r", "chunk", { delta: "first answer" }));
    await settle();
    renderer.handleEvent(attemptStart("r", 1));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(allTexts(api).join("\n")).toContain("first answer");
  });

  it("T-1282 attempt=2 는 현재 답 초안 메시지를 지우고, 남는 것은 failover 알림과 새 답뿐이다", async () => {
    const { api, renderer, logger } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(attemptStart("r", 1));
    renderer.handleEvent(event("r", "chunk", { delta: "abc stale" }));
    await settle();
    renderer.handleEvent(failoverNotice("r"));
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    renderer.handleEvent(event("r", "chunk", { delta: "xyz fresh" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    const sent = await sentMessages(api);
    const stale = sent.find((m) => m.text.includes("abc stale"))!;
    const fresh = sent.find((m) => m.text.includes("xyz fresh"))!;
    const notice = sent.find((m) => m.text.includes("다음 후보로"))!;
    expect(deletedIds(api)).toEqual([stale.id]);
    expect(fresh.id).not.toBe(stale.id);
    const remaining = sent.filter((m) => !deletedIds(api).includes(m.id)).map((m) => m.id);
    expect(remaining.sort()).toEqual([notice.id, fresh.id].sort());
    // 새 답 메시지에 앞 시도 글이 섞이지 않는다.
    const freshEdits = api.editMessageText.mock.calls.filter(([, id]) => id === fresh.id).map(([, , text]) => String(text));
    expect([fresh.text, ...freshEdits].join("\n")).not.toContain("abc stale");
    expect(discardWarnings(logger)).toHaveLength(0);
  });

  it("T-1356 R1·R3 도구 앞에서 확정된 같은 시도의 글도 attempt=2 에 지운다 — 도구 메시지·failover 알림·새 답은 남는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: "before tool" }));
    await settle();
    renderer.handleEvent(event("r", "tool.start", { toolUseId: "t1", toolName: "read" }));
    renderer.handleEvent(event("r", "tool.done", { toolUseId: "t1", isError: false }));
    renderer.handleEvent(event("r", "chunk", { delta: "after tool" }));
    await settle();
    renderer.handleEvent(failoverNotice("r"));
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    renderer.handleEvent(event("r", "chunk", { delta: "next model" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);

    const sent = await sentMessages(api);
    const beforeTool = sent.find((m) => m.text.includes("before tool"))!;
    const afterTool = sent.find((m) => m.text.includes("after tool"))!;
    expect([...deletedIds(api)].sort()).toEqual([beforeTool.id, afterTool.id].sort());
    for (const kept of ["read", "다음 후보로", "next model"]) {
      const message = sent.find((m) => m.text.includes(kept));
      expect(message, kept).toBeDefined();
      expect(deletedIds(api)).not.toContain(message!.id);
    }
  });

  it("T-1282 첫 sendMessage 가 날아가는 중에 attempt=2 가 와도 그 메시지가 정해진 뒤 지운다", async () => {
    const { api, renderer } = makeRenderer();
    let release: (value: { message_id: number }) => void = () => undefined;
    api.sendMessage.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: "in flight" }));
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    release({ message_id: 555 });
    await settle();
    expect(deletedIds(api)).toEqual([555]);
    renderer.handleEvent(event("r", "run.completed"));
    await settle();
  });

  it("T-1282 deleteMessage 가 실패하면 telegram.stream.discard_failed 경고를 남기고 run 은 계속한다", async () => {
    const { api, renderer, logger } = makeRenderer();
    api.deleteMessage.mockRejectedValueOnce(new Error("message can't be deleted"));
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: "stale" }));
    await settle();
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    renderer.handleEvent(event("r", "chunk", { delta: "fresh after failure" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();
    expect(discardWarnings(logger)).toHaveLength(1);
    expect(allTexts(api).join("\n")).toContain("fresh after failure");
  });

  it("T-1282 앞 시도가 글을 내지 않았으면 attempt=2 는 아무 메시지도 지우지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(failoverNotice("r"));
    renderer.handleEvent(attemptStart("r", 2));
    renderer.handleEvent(event("r", "chunk", { delta: "only answer" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(allTexts(api).join("\n")).toContain("only answer");
  });
});

describe("TelegramRunRenderer — failover 때 앞 시도 글 전부 지우기·도구 줄 표시 (T-1356)", () => {
  /** One attempt that writes, runs a tool, and writes again — the second text arrives as a rotated new message. */
  async function attemptWithTool(renderer: TelegramRunRenderer, prefix: string, toolUseId: string) {
    renderer.handleEvent(event("r", "chunk", { delta: `${prefix} before` }));
    await settle();
    renderer.handleEvent(event("r", "tool.start", { toolUseId, toolName: "read" }));
    renderer.handleEvent(event("r", "tool.done", { toolUseId, isError: false }));
    renderer.handleEvent(event("r", "chunk", { delta: `${prefix} after` }));
    await settle();
  }
  const idOf = (sent: { id: number; text: string }[], text: string) => sent.find((m) => m.text.includes(text))!.id;
  const earlierMark = telegramText("ko").toolBoard.earlierAttempt;

  it("T-1356 R2 첫 삭제가 실패해도 나머지 메시지는 지우고 경고는 1건, run 은 끝까지 마감한다", async () => {
    const { api, renderer, logger } = makeRenderer();
    api.deleteMessage.mockRejectedValueOnce(new Error("message can't be deleted"));
    renderer.begin("r", target);
    await attemptWithTool(renderer, "a1", "t1");
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    renderer.handleEvent(event("r", "chunk", { delta: "fresh" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);

    const sent = await sentMessages(api);
    expect([...deletedIds(api)].sort()).toEqual([idOf(sent, "a1 before"), idOf(sent, "a1 after")].sort());
    expect(discardWarnings(logger)).toHaveLength(1);
    expect(allTexts(api).join("\n")).toContain("fresh");
  });

  it("T-1356 R4·R5 연속 failover — 앞 두 시도의 글은 정확히 한 번씩 지우고 마지막 시도의 글은 남긴다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    await attemptWithTool(renderer, "a1", "t1");
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    await attemptWithTool(renderer, "a2", "t2");
    renderer.handleEvent(attemptStart("r", 3));
    await settle();
    await attemptWithTool(renderer, "a3", "t3");
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);

    const sent = await sentMessages(api);
    const earlier = ["a1 before", "a1 after", "a2 before", "a2 after"].map((t) => idOf(sent, t));
    expect([...deletedIds(api)].sort()).toEqual([...earlier].sort());
    for (const kept of ["a3 before", "a3 after"]) expect(deletedIds(api)).not.toContain(idOf(sent, kept));
  });

  it("T-1356 R5 failover 없이 회전만 한 시도의 글은 지우지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(attemptStart("r", 2));
    await attemptWithTool(renderer, "a2", "t1");
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });

  it("T-1356 R6 회전된 메시지의 첫 send 가 날아가는 중이면 정해진 뒤 지우고, 그 뒤로 그 메시지를 고치지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    let release: (value: { message_id: number }) => void = () => undefined;
    api.sendMessage.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: "held before" }));
    await settle();
    renderer.handleEvent(event("r", "tool.start", { toolUseId: "t1", toolName: "read" }));
    renderer.handleEvent(event("r", "tool.done", { toolUseId: "t1", isError: false }));
    renderer.handleEvent(event("r", "chunk", { delta: "after" }));
    await settle();
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    expect(deletedIds(api)).not.toContain(555);
    release({ message_id: 555 });
    await settle();
    expect(deletedIds(api).filter((id) => id === 555)).toHaveLength(1);
    const deleteOrder = api.deleteMessage.mock.invocationCallOrder[deletedIds(api).indexOf(555)]!;
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    expect(
      api.editMessageText.mock.calls.filter(
        ([, id], i) => id === 555 && api.editMessageText.mock.invocationCallOrder[i]! > deleteOrder,
      ),
    ).toHaveLength(0);
  });

  it("T-1356 R7 상태 메시지는 지우지 않고 앞 시도 도구 줄에 '앞 시도에서 실행됨'을 붙여 다시 그린다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    await attemptWithTool(renderer, "a1", "t1");
    await settle(1200);
    renderer.handleEvent(attemptStart("r", 2));
    await settle(1200);

    const sent = await sentMessages(api);
    const statusId = sent.find((m) => m.text.includes("read") && !m.text.includes("a1"))!.id;
    const statusEdits = api.editMessageText.mock.calls.filter(([, id]) => id === statusId).map(([, , text]) => String(text));
    expect(statusEdits.some((text) => text.includes(`read · ${earlierMark}`))).toBe(true);
    expect(deletedIds(api)).not.toContain(statusId);
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
  });

  it("T-1356 R7b 도구가 없던 시도면 failover 가 상태 메시지를 만들지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: "stale" }));
    await settle();
    renderer.handleEvent(attemptStart("r", 2));
    await settle(1200);
    renderer.handleEvent(event("r", "chunk", { delta: "fresh" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    expect(allTexts(api).join("\n")).not.toContain(earlierMark);
    const sent = await sentMessages(api);
    expect(sent.map((m) => m.text).every((t) => t.includes("stale") || t.includes("fresh"))).toBe(true);
  });

  it("T-1356 R8 앞 시도만 글을 내고 새 시도가 글 없이 끝나면 마감은 '텍스트 답변 없음'이다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    await attemptWithTool(renderer, "a1", "t1");
    renderer.handleEvent(attemptStart("r", 2));
    await settle();
    renderer.handleEvent(event("r", "tool.start", { toolUseId: "t2", toolName: "grep" }));
    renderer.handleEvent(event("r", "tool.done", { toolUseId: "t2", isError: false }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    const noText = telegramText("ko").run.noTextReply("read, grep");
    expect(allTexts(api)).toContain(noText);
  });
});

describe("TelegramRunRenderer — failover 때 4096 초과 나머지 메시지까지 지우기 (T-1358)", () => {
  /** A body longer than one Telegram message: the preview keeps the head, the tail goes out as overflow. */
  const longBody = (tag: string, words = 2600) => `${tag}-head ${`${tag} `.repeat(words)}${tag}-tail`;
  /** One attempt that writes a long body, then runs a tool, so the long message is rotated and settled. */
  async function longThenTool(renderer: TelegramRunRenderer, tag: string, words?: number) {
    renderer.handleEvent(event("r", "chunk", { delta: longBody(tag, words) }));
    await settle(1200);
    renderer.handleEvent(event("r", "tool.start", { toolUseId: `${tag}-t`, toolName: "read" }));
    renderer.handleEvent(event("r", "tool.done", { toolUseId: `${tag}-t`, isError: false }));
    renderer.handleEvent(event("r", "chunk", { delta: `${tag} after tool` }));
    await settle(1200);
  }
  /** Every sent message carrying the attempt's text (preview, overflow, and the rotated next message). */
  const attemptIds = (sent: { id: number; text: string }[], tag: string) =>
    sent.filter((m) => m.text.includes(tag)).map((m) => m.id);

  it("T-1358 회전된 답 세그먼트의 4096 초과 나머지 메시지도 failover 때 지운다", async () => {
    const { api, renderer, logger } = makeRenderer();
    renderer.begin("r", target);
    await longThenTool(renderer, "a1");
    const before = await sentMessages(api);
    // Precondition: the tail went out as its own message, beyond the preview.
    expect(before.filter((m) => m.text.includes("a1-tail"))).toHaveLength(1);
    expect(before.filter((m) => m.text.includes("a1-head"))).toHaveLength(1);
    renderer.handleEvent(failoverNotice("r"));
    renderer.handleEvent(attemptStart("r", 2));
    await settle(200);
    renderer.handleEvent(event("r", "chunk", { delta: "fresh answer" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);

    const sent = await sentMessages(api);
    const earlier = attemptIds(sent, "a1");
    expect(earlier.length).toBeGreaterThanOrEqual(3);
    expect([...deletedIds(api)].sort()).toEqual([...earlier].sort());
    for (const kept of ["read", "다음 후보로", "fresh answer"]) {
      const message = sent.find((m) => m.text.includes(kept) && !m.text.includes("a1"));
      expect(message, kept).toBeDefined();
      expect(deletedIds(api)).not.toContain(message!.id);
    }
    expect(discardWarnings(logger)).toHaveLength(0);
  });

  it("T-1358 나머지 전송이 아직 날아가는 중에 failover 가 오면 전송이 끝난 뒤 그 메시지도 지운다", async () => {
    const { api, renderer } = makeRenderer();
    let release: () => void = () => undefined;
    const base = api.sendMessage.getMockImplementation()!;
    api.sendMessage.mockImplementation(async (...args: unknown[]) => {
      if (String(args[1]).includes("a1-tail")) {
        await new Promise<void>((resolve) => { release = resolve; });
        return { message_id: 900 };
      }
      return base(...args);
    });
    renderer.begin("r", target);
    await longThenTool(renderer, "a1");
    renderer.handleEvent(attemptStart("r", 2));
    await settle(200);
    expect(deletedIds(api)).not.toContain(900);
    release();
    await settle(200);
    expect(deletedIds(api).filter((id) => id === 900)).toHaveLength(1);
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
  });

  it("T-1358 나머지 메시지 삭제 하나가 실패해도 남은 메시지를 계속 지우고 경고는 실패 수만큼 남긴다", async () => {
    const { api, renderer, logger } = makeRenderer();
    renderer.begin("r", target);
    // Long enough for two overflow messages.
    await longThenTool(renderer, "a1", 5200);
    const before = await sentMessages(api);
    const overflow = before.filter((m) => m.text.includes("a1") && !m.text.includes("a1-head") && !m.text.includes("after tool"));
    expect(overflow.length).toBeGreaterThanOrEqual(2);
    const failingId = overflow[0]!.id;
    const base = api.deleteMessage.getMockImplementation();
    api.deleteMessage.mockImplementation(async (_chat: unknown, id: unknown) => {
      if (id === failingId) throw new Error("message can't be deleted");
      return base ? base(_chat, id) : true;
    });
    renderer.handleEvent(attemptStart("r", 2));
    await settle(200);
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);

    const earlier = attemptIds(await sentMessages(api), "a1");
    expect([...deletedIds(api)].sort()).toEqual([...earlier].sort());
    expect(discardWarnings(logger)).toHaveLength(1);
  });

  it("T-1358 미리보기 첫 전송이 실패해 본문 전체가 나머지로 간 회전 세그먼트도 failover 때 지운다", async () => {
    const { api, renderer } = makeRenderer();
    api.sendMessage.mockRejectedValueOnce(Object.assign(new Error("Bad Request"), { error_code: 400 }));
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: "lost preview" }));
    await settle(200);
    renderer.handleEvent(event("r", "tool.start", { toolUseId: "t1", toolName: "read" }));
    renderer.handleEvent(event("r", "tool.done", { toolUseId: "t1", isError: false }));
    renderer.handleEvent(event("r", "chunk", { delta: "after" }));
    await settle(1200);
    // The rejected first send has no id; every send that did land and carries the text is an overflow message.
    const outcomes = await Promise.allSettled(api.sendMessage.mock.results.map((r) => r.value as Promise<{ message_id: number }>));
    const deliveredIds = api.sendMessage.mock.calls.flatMap(([, text], i) => {
      const outcome = outcomes[i]!;
      return String(text).includes("lost preview") && outcome.status === "fulfilled" ? [outcome.value.message_id] : [];
    });
    expect(deliveredIds.length).toBeGreaterThanOrEqual(1);
    renderer.handleEvent(attemptStart("r", 2));
    await settle(200);
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    for (const id of deliveredIds) expect(deletedIds(api)).toContain(id);
  });

  it("T-1358 failover 없이 끝난 run 은 4096 초과 나머지를 보내고 아무것도 지우지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    await longThenTool(renderer, "a1");
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    const sent = await sentMessages(api);
    expect(sent.filter((m) => m.text.includes("a1-tail"))).toHaveLength(1);
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });
});
