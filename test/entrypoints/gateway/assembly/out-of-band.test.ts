/**
 * Out-of-band 배달의 Telegram 갈래 조립 (T-163) — 방의 현재 프로젝트를 어떻게 정하고, 다른 프로젝트의
 * 예약 결과를 보관함에 넣고 한 줄 알림만 보내는지. 규칙 자체는 `out-of-band-router.test.ts` 가 보고,
 * 여기서는 바인딩·키·보관함이 실제 저장소로 맞물리는지를 본다(설계 run 20261023_telegram-cron-hold §5 C11–C16).
 */
import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { createInboxAppender, createOutOfBandDelivery, createOutOfBandRecorder, wireCronDelivery } from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import { inboxRecordText, outOfBandRecordText } from "../../../../src/app/notifications/out-of-band-record.js";
import type { RuntimeEvent } from "../../../../src/contracts/runtime-events.js";
import { MissedInbox } from "../../../../src/platform/projects/missed-inbox.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import type { OriginRoomDelivery } from "../../../../src/contracts/channels/capabilities.js";
import { routeTelegramOrigin } from "../../../../src/adapters/channels/telegram/origin-room.js";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { apiError, threadNotFound } from "../../../helpers/telegram-topics.js";
import type { CronDeliveryTarget, NoticeDelivery } from "../../../../src/contracts/cron/delivery.js";
import type { MissedNotificationKind } from "../../../../src/contracts/gateway/missed-notifications.js";
import { DEFAULT_PROJECT_ID } from "../../../../src/core/routing/session-key.js";
import { ScheduledResultFileShelf } from "../../../../src/app/cron/scheduled-result-files.js";

const CHAT = 4242;
let dataDir: string;

beforeEach(() => {
  dataDir = makeTempDir("sponge-oob-telegram-");
});
afterEach(() => {
  cleanupDir(dataDir);
});

type TopicDelivery = (chatId: number, project: string, text: string, onSent?: (topicId: number) => void) => Promise<"sent" | "off" | "failed">;

/**
 * A project topic that took the text, the way the adapter reports it: `onSent` hears the topic before "sent"
 * (`TelegramAdapter.deliverToProjectTopic`). T-1227: the delivery counts the text as landed only through that key.
 */
const SENT_TOPIC = 500;
const topicSent: TopicDelivery = async (_chatId, _project, _text, onSent) => {
  onSent?.(SENT_TOPIC);
  return "sent";
};

type Forget = (chatId: number, topicId: number, err: unknown) => boolean;

function assemble(
  opts: {
    binding?: string;
    topicBindings?: Record<number, string>;
    topicDelivery?: TopicDelivery;
    /** T-198: gives the adapter `forgetDeletedTopic`, backed by the real topic object over the project store. */
    withForget?: boolean;
    /** T-198: what a send to this session key throws (`undefined`: it succeeds). */
    sendFailure?: (sessionKey: string, text: string) => unknown;
    /** T-221: whether the adapter implements the optional `notifyOwner` (default: it does). */
    withNotifyOwner?: boolean;
    /** T-232: gives the adapter `notifyOwnerInConversation`, resolving to this key (`null`: to undefined). */
    ownerChatKey?: string | null;
    /** T-1822: the registered projects (default: daily and crawl). */
    projects?: readonly string[];
  } = {},
) {
  const logger = new InMemoryStructuredLogger();
  const projectStore = new ProjectStore({ dataDir });
  for (const name of opts.projects ?? ["daily", "crawl"]) projectStore.createProject({ name, tone: "concise and natural." });
  if (opts.binding) projectStore.setBinding(telegramBindingKey(CHAT), opts.binding);
  for (const [topic, name] of Object.entries(opts.topicBindings ?? {})) {
    projectStore.setBinding(telegramBindingKey(CHAT, Number(topic)), name);
  }
  // Only a test that passes `topicDelivery` gets an adapter with topic delivery; the T-163 cases keep the
  // adapter they always had.
  const deliverToProjectTopic = vi.fn<TopicDelivery>(opts.topicDelivery ?? topicSent);
  const missedInbox = new MissedInbox({
    projectDir: (id) => projectStore.projectDir(id),
    inboxFile: (id) => projectStore.missedInboxFile(id),
    takenFile: (id) => projectStore.missedInboxTakenFile(id),
    logger,
  });
  const sendText = vi.fn<ChannelAdapter["sendText"]>(async (text, ctx) => {
    const failure = opts.sendFailure?.(ctx.sessionKey, text);
    if (failure !== undefined) throw failure;
  });
  const topics = new TelegramProjectTopics({ held: new TelegramHeldTurns(),
    api: {} as never,
    logger,
    bindings: {
      resolve: (k) => projectStore.resolveBinding(k),
      list: () => projectStore.listBindings(),
      clear: (k) => projectStore.clearBinding(k),
      bind: (k, p) => projectStore.setBinding(k, p),
    },
  });
  const notifyOwner = vi.fn(async (_text: string) => undefined);
  const notifyOwnerInConversation = vi.fn(async (_text: string) => opts.ownerChatKey ?? undefined);
  const forgetDeletedTopic = vi.fn<Forget>((chatId, topicId, err) => topics.forgetIfDeleted(chatId, topicId, err));
  // T-1537: the adapter's `routeToOriginRoom` is `routeTelegramOrigin` over its own parts; the fake hands it the
  // same parts, so a case without topic delivery or deleted-topic recovery keeps the adapter it always had.
  const telegram: ChannelAdapter & OriginRoomDelivery = {
    start: async () => undefined,
    stop: async () => undefined,
    sendText,
    sendTyping: async () => undefined,
    ...(opts.withNotifyOwner === false ? {} : { notifyOwner }),
    ...(opts.ownerChatKey !== undefined ? { notifyOwnerInConversation } : {}),
    routeToOriginRoom: (sessionKey, text, routing) =>
      routeTelegramOrigin(
        {
          sendTo: (key, body) => sendText(body, { channelId: key, channelType: "telegram", sessionKey: key, isOwner: true }),
          ...(opts.topicDelivery ? { deliverToProjectTopic } : {}),
          ...(opts.withForget ? { forgetDeletedTopic } : {}),
        },
        sessionKey,
        text,
        routing,
      ),
  };
  const channels = new Map<string, ChannelAdapter>([["telegram", telegram]]);
  const deliver = createOutOfBandDelivery(
    { logger, locale: "ko", projectStore, missedInbox, channels },
    { gateway: { get: () => undefined } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
  );
  const sent = () => sendText.mock.calls.map(([text, ctx]) => ({ text, sessionKey: ctx.sessionKey }));
  return {
    deliver: originOf(deliver),
    notice: deliver,
    missedInbox,
    sent,
    deliverToProjectTopic,
    forgetDeletedTopic,
    projectStore,
    logger,
    sendText,
    notifyOwner,
    notifyOwnerInConversation,
  };
}

/** T-1227: the notice delivery at an origin address, called the way the old `deliverOutOfBand(target, text, kind)` was. */
function originOf(deliver: NoticeDelivery) {
  return (target: CronDeliveryTarget, text: string, kind: MissedNotificationKind) => deliver({ address: { kind: "origin", target }, text, kind });
}

const HELD_DAILY = "📬 [daily] 예약 결과 1건 보관됨 — /project use daily 로 확인 (봇의 토픽 모드를 켜면 프로젝트별 토픽으로 받아요)";

describe("deliverOutOfBand — Telegram 방의 현재 프로젝트 (T-163)", () => {
  it("C11 방이 crawl 에 있으면 daily 결과는 보관하고 한 줄 알림만 보낸다", async () => {
    const { deliver, missedInbox, sent } = assemble({ binding: "crawl" });
    const origin = chatIdToSessionKey(CHAT, "daily");
    await deliver({ channelType: "telegram", sessionKey: origin }, "⏰ [daily] 알람\n\n본문", "cronResult");
    expect(sent()).toEqual([{ text: HELD_DAILY, sessionKey: origin }]);
    expect(missedInbox.take("daily")?.items.map((i) => i.text)).toEqual(["⏰ [daily] 알람\n\n본문"]);
  });

  it("C11b 방이 같은 프로젝트면 본문을 바로 보낸다", async () => {
    const { deliver, missedInbox, sent } = assemble({ binding: "daily" });
    const origin = chatIdToSessionKey(CHAT, "daily");
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: "본문", sessionKey: origin }]);
    expect(missedInbox.take("daily")).toBeUndefined();
  });

  it("C12 바인딩 없는 방은 기본 프로젝트로 본다 — 기본 프로젝트 결과는 바로 보낸다", async () => {
    const { deliver, sent } = assemble();
    const origin = chatIdToSessionKey(CHAT);
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: "본문", sessionKey: origin }]);
  });

  it("C13 바인딩 없는 방에 다른 프로젝트 결과가 오면 보관하고 알린다", async () => {
    const { deliver, missedInbox, sent } = assemble();
    const origin = chatIdToSessionKey(CHAT, "crawl");
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent().map((s) => s.text)).toEqual(["📬 [crawl] 예약 결과 1건 보관됨 — /project use crawl 로 확인 (봇의 토픽 모드를 켜면 프로젝트별 토픽으로 받아요)"]);
    expect(missedInbox.take("crawl")?.items).toHaveLength(1);
  });

  it("T-1822 N7a 바인딩 없는 방, 프로젝트가 pmcron 하나뿐이면 그 결과는 보관 없이 본문으로 간다", async () => {
    const { deliver, missedInbox, sent, logger } = assemble({ projects: ["pmcron"] });
    const origin = chatIdToSessionKey(CHAT, "pmcron");
    await deliver({ channelType: "telegram", sessionKey: origin }, "⏰ [pmcron] 본문", "cronResult");
    expect(sent()).toEqual([{ text: "⏰ [pmcron] 본문", sessionKey: origin }]);
    expect(missedInbox.take("pmcron")).toBeUndefined();
    expect(logger.snapshot().filter((e) => e.event === "gateway.oob.held_for_project")).toHaveLength(0);
  });

  // "First" is the first of the registry's (sorted) name list — the same list a typed message's default reads
  // (`resolveChannelProject`), so work registered first still loses to stocks.
  it("T-1822 N7b 바인딩 없는 방, daily 없이 work·stocks 면 첫 프로젝트(이름 순 stocks) 결과만 본문, work 는 보관과 한 줄", async () => {
    const { deliver, missedInbox, sent } = assemble({ projects: ["work", "stocks"] });
    const stocksOrigin = chatIdToSessionKey(CHAT, "stocks");
    await deliver({ channelType: "telegram", sessionKey: stocksOrigin }, "stocks 본문", "cronResult");
    const workOrigin = chatIdToSessionKey(CHAT, "work");
    await deliver({ channelType: "telegram", sessionKey: workOrigin }, "work 본문", "cronResult");
    expect(sent()[0]).toEqual({ text: "stocks 본문", sessionKey: stocksOrigin });
    expect(sent()[1]?.text).toContain("[work]");
    expect(sent()[1]?.text).not.toContain("work 본문");
    expect(missedInbox.take("stocks")).toBeUndefined();
    expect(missedInbox.take("work")?.items.map((i) => i.text)).toEqual(["work 본문"]);
  });

  it("T-1822 N8 레지스트리를 못 읽으면 바인딩 없는 방에 본문을 그 방 것처럼 보내지 않는다 — 보관도 못 하면 hold_failed 와 본문", async () => {
    const { deliver, sent, logger, projectStore } = assemble({ projects: ["pmcron"] });
    const registry = dataLayout(dataDir).projectRegistryFile;
    expect(fs.existsSync(registry), "레지스트리 파일 위치").toBe(true);
    fs.writeFileSync(registry, "{ not json");
    expect(projectStore.listProjectNames().ok).toBe(false);
    const origin = chatIdToSessionKey(CHAT, "pmcron");
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    // Deciding nothing sends it down the hold path; the inbox cannot take it either, so the body is not lost.
    expect(logger.snapshot().find((e) => e.event === "gateway.oob.hold_failed")).toMatchObject({ projectId: "pmcron" });
    expect(sent()).toEqual([{ text: "본문", sessionKey: origin }]);
    expect(projectStore.resolveBinding(telegramBindingKey(CHAT))).toBeUndefined();
  });

  it("T-1822 N9 전달은 읽기만 한다 — 바인딩·레지스트리 바이트가 그대로다", async () => {
    const { deliver, projectStore } = assemble({ projects: ["pmcron"] });
    const registry = dataLayout(dataDir).projectRegistryFile;
    const before = fs.readFileSync(registry, "utf8");
    await deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "pmcron") }, "본문", "cronResult");
    expect(fs.readFileSync(registry, "utf8")).toBe(before);
    expect(projectStore.listBindings()).toEqual({});
  });

  it("C14 포럼 토픽 origin 도 방(chat) 바인딩으로 판정하고, 알림은 그 토픽으로 간다", async () => {
    const { deliver, missedInbox, sent } = assemble({ binding: "crawl" });
    const origin = chatIdToSessionKey(CHAT, "daily", 77);
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: HELD_DAILY, sessionKey: origin }]);
    expect(missedInbox.take("daily")?.items).toHaveLength(1);
  });

  it("C15 (T-221 O1) Telegram 키로 읽히지 않는 origin 의 예약 결과는 보내지 않고 warn 을 남긴 뒤 그 프로젝트 보관함에 1건 (T-1227: 드롭 대신 보관)", async () => {
    const { deliver, missedInbox, sent, notifyOwner, logger } = assemble({ binding: "crawl" });
    const origin = "project:daily:cli:main";
    expect(await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(sent()).toEqual([]);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "cronResult", sessionKey: origin, text: "본문" })]);
    const warns = logger.snapshot().filter((e) => e.event === "cron.delivery.no_telegram_target");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ level: "warn", wsEvent: "cronResult", sessionKey: origin });
  });

  it("C16 보안 경고는 방이 다른 프로젝트여도 바로 보낸다", async () => {
    const { deliver, missedInbox, sent } = assemble({ binding: "crawl" });
    const origin = chatIdToSessionKey(CHAT, "daily");
    await deliver({ channelType: "telegram", sessionKey: origin }, "경고", "securityAlert");
    expect(sent()).toEqual([{ text: "경고", sessionKey: origin }]);
    expect(missedInbox.take("daily")).toBeUndefined();
  });
});

describe("deliverOutOfBand — 토픽 키와 토픽 없는 키 (T-196)", () => {
  const SENT: TopicDelivery = topicSent;
  it("T-196 TT18 토픽 키는 그 토픽의 바인딩으로 판정한다 — 방과 달라도 본문을 그 토픽에 보낸다", async () => {
    const { deliver, missedInbox, sent, deliverToProjectTopic } = assemble({ binding: "crawl", topicBindings: { 7: "daily" }, topicDelivery: SENT });
    const origin = chatIdToSessionKey(CHAT, "daily", 7);
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: "본문", sessionKey: origin }]);
    expect(missedInbox.take("daily")).toBeUndefined();
    expect(deliverToProjectTopic).not.toHaveBeenCalled();
  });

  it("T-196 TT19 토픽 키의 프로젝트가 그 토픽과 다르면 보관하고, 토픽 경로는 쓰지 않는다", async () => {
    const { deliver, missedInbox, sent, deliverToProjectTopic } = assemble({ binding: "daily", topicBindings: { 7: "daily" }, topicDelivery: SENT });
    const origin = chatIdToSessionKey(CHAT, "crawl", 7);
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent().map((s) => s.text)).toEqual([
      "📬 [crawl] 예약 결과 1건 보관됨 — /project use crawl 로 확인 (봇의 토픽 모드를 켜면 프로젝트별 토픽으로 받아요)",
    ]);
    expect(missedInbox.take("crawl")?.items).toHaveLength(1);
    expect(deliverToProjectTopic).not.toHaveBeenCalled();
  });

  it("T-196 TT20 토픽 키에는 토픽 모드 확인 경로가 열리지 않는다 (토픽 바인딩 없는 토픽 포함)", async () => {
    const { deliver, deliverToProjectTopic } = assemble({ binding: "crawl", topicDelivery: SENT });
    await deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily", 77) }, "본문", "cronResult");
    expect(deliverToProjectTopic).not.toHaveBeenCalled();
  });

  it("T-196 TT21 토픽 없는 키 + 방과 다른 프로젝트 → 그 프로젝트 토픽으로 보내고 보관하지 않는다", async () => {
    const { deliver, missedInbox, sent, deliverToProjectTopic } = assemble({ binding: "crawl", topicDelivery: SENT });
    const origin = chatIdToSessionKey(CHAT, "daily");
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(deliverToProjectTopic).toHaveBeenCalledExactlyOnceWith(CHAT, "daily", "본문", expect.any(Function));
    expect(sent()).toEqual([]);
    expect(missedInbox.take("daily")).toBeUndefined();
  });

  it("T-196 TT21 토픽 경로가 off 면 지금처럼 보관하고 한 줄 알림", async () => {
    const { deliver, missedInbox, sent } = assemble({ binding: "crawl", topicDelivery: async () => "off" });
    const origin = chatIdToSessionKey(CHAT, "daily");
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: HELD_DAILY, sessionKey: origin }]);
    expect(missedInbox.take("daily")?.items).toHaveLength(1);
  });

  it("T-196 TT21b 바인딩이 하나도 없으면 기본 프로젝트로 보고 본문을 보낸다", async () => {
    const { deliver, sent, deliverToProjectTopic } = assemble({ topicDelivery: SENT });
    const origin = chatIdToSessionKey(CHAT);
    await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: "본문", sessionKey: origin }]);
    expect(deliverToProjectTopic).not.toHaveBeenCalled();
  });
});

describe("deliverOutOfBand — 토픽 키가 지운 토픽을 만나면 한 번 다시 라우팅 (T-198)", () => {
  const TOPIC = 7;
  const topicOrigin = (project: string) => chatIdToSessionKey(CHAT, project, TOPIC);
  /** Sends to the deleted topic fail the way Telegram answers; the room (no topic) works. */
  const topicGone = (sessionKey: string): unknown => (sessionKey.includes(`:topic:${TOPIC}`) ? threadNotFound() : undefined);
  const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);
  const HELD_CRAWL = "📬 [crawl] 예약 결과 1건 보관됨 — /project use crawl 로 확인 (봇의 토픽 모드를 켜면 프로젝트별 토픽으로 받아요)";

  it("T-198 C6·C15 토픽 모드 켜짐 — 바인딩을 지우고 프로젝트 토픽으로 한 번 보낸다, 다시 라우팅 로그 1회", async () => {
    const h = assemble({ binding: "crawl", topicBindings: { [TOPIC]: "daily" }, topicDelivery: topicSent, withForget: true, sendFailure: topicGone });
    await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("daily") }, "본문", "cronResult");
    expect(h.projectStore.resolveBinding(telegramBindingKey(CHAT, TOPIC))).toBeUndefined();
    expect(h.projectStore.resolveBinding(telegramBindingKey(CHAT))).toBe("crawl");
    expect(h.deliverToProjectTopic).toHaveBeenCalledExactlyOnceWith(CHAT, "daily", "본문", expect.any(Function));
    expect(h.sent()).toEqual([{ text: "본문", sessionKey: topicOrigin("daily") }]);
    expect(h.missedInbox.take("daily")).toBeUndefined();
    const rerouted = events(h.logger, "gateway.oob.rerouted_from_deleted_topic");
    expect(rerouted).toHaveLength(1);
    expect(rerouted[0]).toMatchObject({ projectId: "daily", kind: "cronResult" });
    expect(events(h.logger, "telegram.topic.binding_cleared")).toEqual([
      expect.objectContaining({ chatId: CHAT, topicId: TOPIC, reason: "thread_not_found" }),
    ]);
  });

  it("T-198 C9·C16 토픽 모드 꺼짐 + 방 프로젝트가 같으면 결과를 방(토픽 없이)에 보낸다", async () => {
    const h = assemble({ binding: "daily", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "off", withForget: true, sendFailure: topicGone });
    await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("daily") }, "본문", "cronResult");
    expect(h.sent()).toEqual([
      { text: "본문", sessionKey: topicOrigin("daily") },
      { text: "본문", sessionKey: chatIdToSessionKey(CHAT, "daily") },
    ]);
    expect(h.missedInbox.take("daily")).toBeUndefined();
  });

  it("T-198 C13·C17·C20 토픽 모드 꺼짐 + 방이 다른 프로젝트면 보관 1회 + 방에 안내, 원점 키는 그대로", async () => {
    const h = assemble({ binding: "crawl", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "off", withForget: true, sendFailure: topicGone });
    const target = Object.freeze({ channelType: "telegram" as const, sessionKey: topicOrigin("daily") });
    await h.deliver(target, "본문", "cronResult");
    expect(target.sessionKey).toBe(topicOrigin("daily"));
    expect(h.sent()).toEqual([
      { text: "본문", sessionKey: topicOrigin("daily") },
      { text: HELD_DAILY, sessionKey: chatIdToSessionKey(CHAT, "daily") },
    ]);
    const held = h.missedInbox.take("daily")?.items;
    expect(held).toHaveLength(1);
    expect(held?.[0]).toMatchObject({ kind: "cronResult", sessionKey: topicOrigin("daily"), text: "본문" });
  });

  it("T-198 C18 토픽 확인이 실패하면(getMe 실패 → failed) 보관하고 안내 — 결과를 잃지 않는다", async () => {
    const h = assemble({ binding: "crawl", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "failed", withForget: true, sendFailure: topicGone });
    await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("daily") }, "본문", "cronResult");
    expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
    expect(h.sent().at(-1)).toEqual({ text: HELD_DAILY, sessionKey: chatIdToSessionKey(CHAT, "daily") });
  });

  it("T-198 C8 보관 안내만 지운 토픽에 막히면 보관은 한 번, 안내 한 줄만 방으로 — 결과 재송신·토픽 전달 없음", async () => {
    // The topic is daily's, the job is crawl's: the result is held and only the notice goes to the topic.
    const h = assemble({ binding: "daily", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "sent", withForget: true, sendFailure: topicGone });
    await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("crawl") }, "본문", "cronResult");
    expect(h.missedInbox.take("crawl")?.items).toHaveLength(1);
    expect(h.sent()).toEqual([
      { text: HELD_CRAWL, sessionKey: topicOrigin("crawl") },
      { text: HELD_CRAWL, sessionKey: chatIdToSessionKey(CHAT, "crawl") },
    ]);
    expect(h.deliverToProjectTopic).not.toHaveBeenCalled();
    expect(events(h.logger, "gateway.oob.rerouted_from_deleted_topic")).toHaveLength(1);
  });

  it("T-198 C19 보안 경고는 바인딩을 지우고 방으로 바로 — 보관하지 않는다", async () => {
    const h = assemble({ binding: "crawl", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "sent", withForget: true, sendFailure: topicGone });
    await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("daily") }, "경고", "securityAlert");
    expect(h.sent()).toEqual([
      { text: "경고", sessionKey: topicOrigin("daily") },
      { text: "경고", sessionKey: chatIdToSessionKey(CHAT, "daily") },
    ]);
    expect(h.deliverToProjectTopic).not.toHaveBeenCalled();
    expect(h.missedInbox.take("daily")).toBeUndefined();
    expect(h.projectStore.resolveBinding(telegramBindingKey(CHAT, TOPIC))).toBeUndefined();
  });

  it("T-198 C7 다시 라우팅의 송신도 실패하면 보관함에 1건(held, T-1227: 던지는 대신)이고 세 번째 시도는 없다", async () => {
    const roomDown = apiError(403, "Forbidden: bot was blocked by the user");
    const h = assemble({
      binding: "daily",
      topicBindings: { [TOPIC]: "daily" },
      topicDelivery: async () => "off",
      withForget: true,
      sendFailure: (key) => topicGone(key) ?? roomDown,
    });
    expect(await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("daily") }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "cronResult", text: "본문" })]);
    expect(h.sendText).toHaveBeenCalledTimes(2);
    expect(h.forgetDeletedTopic).toHaveBeenCalledTimes(1);
    expect(events(h.logger, "telegram.topic.binding_cleared")).toHaveLength(1);
  });

  it("T-198 C10 지운 토픽이 아닌 실패는 보관함에 1건(held, T-1227: 던지는 대신)이고 바인딩·다시 라우팅 없음", async () => {
    for (const failure of [apiError(429, "Too Many Requests: retry after 3"), apiError(400, "Bad Request: chat not found"), new Error("socket hang up")]) {
      const h = assemble({ binding: "crawl", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "sent", withForget: true, sendFailure: () => failure });
      expect(await h.deliver({ channelType: "telegram", sessionKey: topicOrigin("daily") }, "본문", "cronResult")).toEqual({ status: "held" });
      expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
      expect(h.sendText).toHaveBeenCalledTimes(1);
      expect(h.projectStore.resolveBinding(telegramBindingKey(CHAT, TOPIC))).toBe("daily");
      expect(h.deliverToProjectTopic).not.toHaveBeenCalled();
      expect(events(h.logger, "gateway.oob.rerouted_from_deleted_topic")).toHaveLength(0);
      expect(events(h.logger, "telegram.topic.binding_cleared")).toHaveLength(0);
      cleanupDir(dataDir);
      dataDir = makeTempDir("sponge-oob-telegram-");
    }
  });

  it("T-198 C11 토픽 없는 키는 지운 토픽 정리를 부르지 않는다 (실패는 T-1227 부터 보관함에 1건, held)", async () => {
    const failure = apiError(400, "Bad Request: chat not found");
    const h = assemble({ binding: "daily", topicDelivery: async () => "sent", withForget: true, sendFailure: () => failure });
    expect(await h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
    expect(h.forgetDeletedTopic).not.toHaveBeenCalled();
  });

  it("T-198 C12 텔레그램이 아닌 키는 텔레그램 갈래에 들어가지 않는다", async () => {
    const h = assemble({ withForget: true, sendFailure: topicGone });
    // T-1227: the "gateway not ready" failure no longer throws — it is logged and the text is kept in the inbox.
    expect(await h.deliver({ channelType: "cli", sessionKey: "project:daily:cli:abc" }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
    expect(h.logger.snapshot().filter((e) => e.event === "gateway.oob.delivery_failed")).toEqual([
      expect.objectContaining({ projectId: "daily", reason: "gateway not ready" }),
    ]);
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.forgetDeletedTopic).not.toHaveBeenCalled();
  });
});

describe("deliverOutOfBand — 대상 없는 키 (T-221)", () => {
  const noTarget = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "cron.delivery.no_telegram_target");

  it("T-221 O2 대상 없는 키의 보안 경고는 owner 1:1 로 notifyOwnerInConversation 한 번 + warn 한 번, 세션 송신 없음 (T-1227: notifyOwner 아님)", async () => {
    const h = assemble({ ownerChatKey: chatIdToSessionKey(6100, "daily") });
    const origin = "project:daily:cli:main";
    await h.deliver({ channelType: "telegram", sessionKey: origin }, "경고", "securityAlert");
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.notifyOwnerInConversation.mock.calls).toEqual([["경고"]]);
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(noTarget(h.logger)).toHaveLength(1);
    expect(noTarget(h.logger)[0]).toMatchObject({ wsEvent: "securityAlert", sessionKey: origin });
  });

  it("T-221 O3 어댑터에 소유자 채팅이 없어도 던지지 않고 warn 을 남기며, 경고는 그 프로젝트 보관함에 1건 (T-1227)", async () => {
    const h = assemble({ withNotifyOwner: false });
    await expect(
      h.deliver({ channelType: "telegram", sessionKey: "project:daily:cli:main" }, "경고", "securityAlert"),
    ).resolves.toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "securityAlert", text: "경고" })]);
    expect(h.sendText).not.toHaveBeenCalled();
    expect(noTarget(h.logger)).toHaveLength(1);
  });

  it("T-221 O4 텔레그램 키는 예전대로 보내고 대상 없음 warn 은 없다", async () => {
    const h = assemble();
    const origin = chatIdToSessionKey(CHAT, "daily");
    await h.deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(h.sent()).toEqual([{ text: "본문", sessionKey: origin }]);
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(noTarget(h.logger)).toHaveLength(0);
  });
});

describe("deliverOutOfBand — 본문이 놓인 대화 (T-229)", () => {
  const TOPIC = 7;
  const NEW_TOPIC = 91;
  const topicGone = (sessionKey: string): unknown => (sessionKey.includes(`:topic:${TOPIC}`) ? threadNotFound() : undefined);
  /** Topic delivery that reports the topic it sent into, the way the adapter does. */
  const sentInto =
    (topicId: number): TopicDelivery =>
    async (_chatId: number, _project: string, _text: string, onSent?: (topicId: number) => void) => {
      onSent?.(topicId);
      return "sent";
    };

  it("T-229 LR-O1 다른 프로젝트 결과가 보관되고 방에 안내만 가면 held", async () => {
    const { deliver, sent } = assemble({ binding: "crawl" });
    const landed = await deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult");
    expect(sent()).toEqual([{ text: HELD_DAILY, sessionKey: chatIdToSessionKey(CHAT, "daily") }]);
    expect(landed).toEqual({ status: "held" });
  });

  it("T-229 LR-O3 같은 프로젝트 토픽 origin 이면 그 토픽 키", async () => {
    const { deliver } = assemble({ topicBindings: { [TOPIC]: "daily" } });
    const origin = chatIdToSessionKey(CHAT, "daily", TOPIC);
    expect(await deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult")).toEqual({ status: "delivered", landedKeys: [origin] });
  });

  it("T-229 LR-O4 지워진 토픽 → 토픽 모드 꺼짐이면 다시 보낸 방 키(origin 아님)", async () => {
    const h = assemble({ binding: "daily", topicBindings: { [TOPIC]: "daily" }, topicDelivery: async () => "off", withForget: true, sendFailure: topicGone });
    const origin = chatIdToSessionKey(CHAT, "daily", TOPIC);
    const landed = await h.deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult");
    expect(landed).toEqual({ status: "delivered", landedKeys: [chatIdToSessionKey(CHAT, "daily")] });
  });

  it("T-229 LR-O5 다른 프로젝트 토픽(지워진 토픽 뒤 새 토픽 포함)이면 onSent 의 topicId 로 만든 키", async () => {
    const h = assemble({ binding: "crawl", topicBindings: { [TOPIC]: "daily" }, topicDelivery: sentInto(NEW_TOPIC), withForget: true, sendFailure: topicGone });
    const landed = await h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily", TOPIC) }, "본문", "cronResult");
    expect(landed).toEqual({ status: "delivered", landedKeys: [chatIdToSessionKey(CHAT, "daily", NEW_TOPIC)] });
    const direct = assemble({ binding: "crawl", topicDelivery: sentInto(NEW_TOPIC) });
    expect(await direct.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult")).toEqual({
      status: "delivered",
      landedKeys: [chatIdToSessionKey(CHAT, "daily", NEW_TOPIC)],
    });
  });

  it("T-229 LR-O2·O6 CLI/WS — 창에 push 하면 origin 키, 창이 없어 보관하면 held", async () => {
    const logger = new InMemoryStructuredLogger();
    const projectStore = new ProjectStore({ dataDir });
    projectStore.createProject({ name: "daily", tone: "concise and natural." });
    const missedInbox = new MissedInbox({
      projectDir: (id) => projectStore.projectDir(id),
      inboxFile: (id) => projectStore.missedInboxFile(id),
      takenFile: (id) => projectStore.missedInboxTakenFile(id),
      logger,
    });
    let windows = 1;
    const deliver = originOf(createOutOfBandDelivery(
      { logger, locale: "ko", projectStore, missedInbox, channels: new Map() },
      { gateway: { get: () => ({ pushToProject: () => windows }) } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
    ));
    const origin = "project:daily:cli:main";
    expect(await deliver({ channelType: "cli", sessionKey: origin }, "본문", "cronResult")).toEqual({ status: "delivered", landedKeys: [origin] });
    windows = 0;
    expect(await deliver({ channelType: "cli", sessionKey: origin }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(missedInbox.take("daily")?.items).toHaveLength(1);
  });

  it("T-235 N6 CLI — 열린 창에는 예약 결과·알림 모두 cronResult 이벤트로, 창이 없으면 각자 종류로 보관한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const projectStore = new ProjectStore({ dataDir });
    projectStore.createProject({ name: "daily", tone: "concise and natural." });
    const missedInbox = new MissedInbox({
      projectDir: (id) => projectStore.projectDir(id),
      inboxFile: (id) => projectStore.missedInboxFile(id),
      takenFile: (id) => projectStore.missedInboxTakenFile(id),
      logger,
    });
    let windows = 1;
    const pushToProject = vi.fn((_projectId: string, _event: string, _payload: unknown) => windows);
    const deliver = originOf(createOutOfBandDelivery(
      { logger, locale: "ko", projectStore, missedInbox, channels: new Map() },
      { gateway: { get: () => ({ pushToProject }) } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
    ));
    const origin = "project:daily:cli:main";
    await deliver({ channelType: "cli", sessionKey: origin }, "결과", "cronResult");
    await deliver({ channelType: "cli", sessionKey: origin }, "알림", "notice");
    expect(pushToProject.mock.calls.map(([, event]) => event)).toEqual(["cronResult", "cronResult"]);
    windows = 0;
    await deliver({ channelType: "cli", sessionKey: origin }, "결과", "cronResult");
    await deliver({ channelType: "cli", sessionKey: origin }, "알림", "notice");
    expect(missedInbox.take("daily")?.items.map((i) => [i.kind, i.text])).toEqual([
      ["cronResult", "결과"],
      ["notice", "알림"],
    ]);
  });

  it("T-229 LR-O7 배선 — 예약 결과만 놓인 대화의 lane 에 덧붙고, 다른 세션 run 은 아무것도 남기지 않는다", async () => {
    const listeners: Array<(e: RuntimeEvent) => void> = [];
    const appendAfterSessionWork = vi.fn(async (_key: string, _text: string, _runId: string) => undefined);
    const runtime = {
      onEvent: (l: (e: RuntimeEvent) => void) => {
        listeners.push(l);
        return () => undefined;
      },
      appendAfterSessionWork,
      clearSessionTranscript: () => undefined,
    };
    const cronKey = "project:daily:cron:abc";
    const scheduler = {
      getJobBySessionKey: (key: string) =>
        key === cronKey ? { id: "cron:abc", name: "수집", origin: { channelType: "telegram", sessionKey: "project:daily:tg:4242" }, firedAtMs: 0 } : undefined,
      settleRun: vi.fn(),
      setOnJobRemoved: () => undefined,
      setHeldFailureDelivery: () => undefined, holdForRetry: () => false,
      setMissedRunNotifier: () => undefined,
    };
    const landedKey = chatIdToSessionKey(CHAT, "daily", 7);
    const deliverNotice = vi.fn<NoticeDelivery>(async () => ({ status: "delivered", landedKeys: [landedKey] }));
    wireCronDelivery({
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      runtime,
      sessionStore: {},
      cronScheduler: scheduler,
      deliverNotice,
      recheckIdle: () => undefined,
    } as never);
    const ev = (sessionKey: string, stream: "assistant" | "run.completed"): RuntimeEvent =>
      ({
        runId: `${sessionKey}-r`,
        sessionId: "s",
        sessionKey,
        at: "t",
        stream,
        data:
          stream === "assistant"
            ? { phase: "message", attempt: 1, model: "m", text: "본문" }
            : { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
      }) as RuntimeEvent;
    for (const key of ["project:daily:tg:4242", cronKey]) {
      for (const l of listeners) {
        l(ev(key, "assistant"));
        l(ev(key, "run.completed"));
      }
    }
    await vi.waitFor(() => expect(appendAfterSessionWork).toHaveBeenCalledTimes(1));
    expect(deliverNotice).toHaveBeenCalledTimes(1);
    expect(appendAfterSessionWork.mock.calls[0]![0]).toBe(landedKey);
    expect(appendAfterSessionWork.mock.calls[0]![1]).toContain("[Scheduled run result — job \"수집\" (cron:abc)");
    // T-1549: the fourth argument is what became of the delivery — absent (not lost) for a delivered result.
    expect(scheduler.settleRun).toHaveBeenCalledWith(cronKey, "completed", "본문", undefined);
  });

  it("T-229 LR-O8 토픽 송신이 실패하면(throw) 놓인 대화로 치지 않는다 (T-1227: 던지는 대신 delivered 가 아닌 결과)", async () => {
    const h = assemble({ sendFailure: () => apiError(500, "boom") });
    const outcome = await h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT) }, "본문", "cronResult");
    expect(outcome.status).not.toBe("delivered");
    expect(outcome).toEqual({ status: "held" });
    expect(h.missedInbox.take(DEFAULT_PROJECT_ID)?.items).toHaveLength(1);
  });
});

describe("createOutOfBandRecorder — 대화에 놓인 바깥 메시지 기록 (T-232)", () => {
  function recorderWith(append: (key: string, text: string, runId: string) => Promise<void>) {
    const logger = new InMemoryStructuredLogger();
    const appendAfterSessionWork = vi.fn(append);
    const appendTranscript = vi.fn();
    const recorder = createOutOfBandRecorder({
      logger,
      runtime: { appendAfterSessionWork, appendTranscript, appendUserMessage: vi.fn() } as never,
      timeZone: "Asia/Seoul",
    });
    return { recorder, appendAfterSessionWork, appendTranscript, logger };
  }
  const KEY = chatIdToSessionKey(CHAT, "daily");

  it("OOB-7 record 는 그 키의 lane 에 정확히 한 번, 조립 함수의 본문으로 덧붙인다", () => {
    const h = recorderWith(async () => undefined);
    h.recorder.record(KEY, "securityAlert", "경고");
    expect(h.appendAfterSessionWork).toHaveBeenCalledTimes(1);
    const [key, text, runId] = h.appendAfterSessionWork.mock.calls[0]!;
    expect(key).toBe(KEY);
    expect(text).toBe(outOfBandRecordText("securityAlert", "경고"));
    expect(runId.startsWith("oob-record-")).toBe(true);
    expect(h.appendTranscript).not.toHaveBeenCalled();
  });

  it("OOB-8 recordInbox 는 항목마다 오래된 순으로 한 줄씩, 빈 목록이면 아무것도 쓰지 않는다", () => {
    const h = recorderWith(async () => undefined);
    const a = { kind: "cronResult", sessionKey: KEY, text: "A", ts: 1 } as const;
    const b = { kind: "securityAlert", sessionKey: KEY, text: "B", ts: 2 } as const;
    h.recorder.recordInbox(KEY, { items: [a, b] });
    expect(h.appendAfterSessionWork.mock.calls.map((c) => c[1])).toEqual([
      inboxRecordText(a, "Asia/Seoul"),
      inboxRecordText(b, "Asia/Seoul"),
    ]);
    h.appendAfterSessionWork.mockClear();
    h.recorder.recordInbox(KEY, { items: [] });
    expect(h.appendAfterSessionWork).not.toHaveBeenCalled();
  });

  it("OOB-9 덧붙이기가 실패하면 던지지 않고 gateway.oob.record_failed warn 하나를 남긴다", async () => {
    const h = recorderWith(async () => {
      throw new Error("disk full");
    });
    expect(() => h.recorder.record(KEY, "notice", "알림")).not.toThrow();
    const failed = () => h.logger.snapshot().filter((e) => e.event === "gateway.oob.record_failed");
    await vi.waitFor(() => expect(failed()).toHaveLength(1));
    expect(failed()[0]).toMatchObject({ sessionKey: KEY, kind: "notice" });
  });
});

describe("deliverOutOfBand — 방 없는 보안 경고의 소유자 채팅 키 (T-232)", () => {
  const origin = "project:daily:cli:main";
  const ownerKey = chatIdToSessionKey(6100, "daily");

  it("OOB-10 notifyOwnerInConversation 이 키를 돌려주면 그 키가 놓인 곳이다", async () => {
    const h = assemble({ ownerChatKey: ownerKey });
    expect(await h.deliver({ channelType: "telegram", sessionKey: origin }, "경고", "securityAlert")).toEqual({ status: "delivered", landedKeys: [ownerKey] });
    expect(h.notifyOwnerInConversation.mock.calls).toEqual([["경고"]]);
    expect(h.notifyOwner).not.toHaveBeenCalled();
  });

  it("OOB-11 notifyOwnerInConversation 이 없는 어댑터는 소유자에게 못 가고 보관함에 1건 (T-1227: notifyOwner 를 부르지 않는다)", async () => {
    const h = assemble();
    expect(await h.deliver({ channelType: "telegram", sessionKey: origin }, "경고", "securityAlert")).toEqual({ status: "held" });
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "securityAlert", text: "경고" })]);
  });

  it("OOB-12 소유자 채팅 키를 모르면(undefined) 놓인 곳 없음 — T-1227 부터 보관함에 1건", async () => {
    const h = assemble({ ownerChatKey: null });
    expect(await h.deliver({ channelType: "telegram", sessionKey: origin }, "경고", "securityAlert")).toEqual({ status: "held" });
    expect(h.notifyOwnerInConversation).toHaveBeenCalledTimes(1);
    expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
  });

  it("OOB-13 방 없는 키의 예약 결과는 소유자에게 보내지 않고 그 프로젝트 보관함에 1건 (T-1227: 드롭 대신 보관)", async () => {
    const h = assemble({ ownerChatKey: ownerKey });
    expect(await h.deliver({ channelType: "telegram", sessionKey: origin }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "cronResult", sessionKey: origin, text: "본문" })]);
    expect(h.notifyOwner).not.toHaveBeenCalled();
    expect(h.notifyOwnerInConversation).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });
});

// T-850 — 본문이 대화에 닿지 않으면 보관함에 정확히 한 번 들어간다. T-1227 부터 배달은 던지지 않고, 송신 실패 뒤의
// 보관(예전 호출자 몫)도 배달 안에서 한다 — 보관한 뒤 안내 한 줄만 실패하면 다시 넣지 않는다.
describe("deliverOutOfBand — 보관한 뒤의 실패는 던지지 않는다 (T-850)", () => {
  const TOPIC = 7;
  const topicGone = (sessionKey: string): unknown => (sessionKey.includes(`:topic:${TOPIC}`) ? threadNotFound() : undefined);
  const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);
  const isNotice = (text: string) => text.startsWith("📬");

  it("T-850 C5 같은 프로젝트 방으로의 송신이 실패하고 보관하지 않았으면 배달이 보관함에 1건 넣는다 (T-1227: 던지는 대신 held)", async () => {
    const failure = apiError(500, "boom");
    const h = assemble({ binding: "daily", sendFailure: () => failure });
    expect(await h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult")).toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "cronResult", text: "본문" })]);
    expect(events(h.logger, "gateway.oob.held_notice_failed")).toHaveLength(0);
  });

  it("T-850 C6 보관 뒤 안내만 실패하면 held 로 돌아오고 보관함엔 한 건, 실패는 로그에", async () => {
    const h = assemble({ binding: "crawl", sendFailure: (_key, text) => (isNotice(text) ? apiError(500, "boom") : undefined) });
    await expect(h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult")).resolves.toEqual({ status: "held" });
    expect(h.missedInbox.take("daily")?.items).toHaveLength(1);
    expect(events(h.logger, "gateway.oob.held_notice_failed")).toEqual([
      expect.objectContaining({ projectId: "daily", kind: "cronResult" }),
    ]);
  });

  it("T-850 C7′ 앞 호출의 보관이 다음 호출로 새지 않는다 (T-1227: 다음 호출은 던지는 대신 제 보관함에 1건)", async () => {
    const failure = apiError(500, "boom");
    const h = assemble({ binding: "crawl", sendFailure: () => failure });
    await expect(h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult")).resolves.toEqual({ status: "held" });
    await expect(h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "crawl") }, "본문2", "cronResult")).resolves.toEqual({ status: "held" });
    // Had the first call's hold leaked, the second would count as already kept and add nothing.
    expect(h.missedInbox.take("crawl")?.items.map((i) => i.text)).toEqual(["본문2"]);
    expect(events(h.logger, "gateway.oob.delivery_failed")).toEqual([expect.objectContaining({ projectId: "crawl", kind: "cronResult" })]);
  });

  it("T-850 C8′ 지운 토픽에서 보관 안내를 방으로 다시 보내다 또 실패해도 던지지 않는다 — 보관은 한 건, 바인딩은 정리", async () => {
    const roomDown = apiError(403, "Forbidden: bot was blocked by the user");
    const h = assemble({
      binding: "daily",
      topicBindings: { [TOPIC]: "daily" },
      topicDelivery: async () => "sent",
      withForget: true,
      sendFailure: (key) => topicGone(key) ?? roomDown,
    });
    await expect(h.deliver({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "crawl", TOPIC) }, "본문", "cronResult")).resolves.toEqual({ status: "held" });
    expect(h.missedInbox.take("crawl")?.items).toHaveLength(1);
    expect(h.forgetDeletedTopic).toHaveBeenCalledTimes(1);
    expect(events(h.logger, "gateway.oob.rerouted_from_deleted_topic")).toHaveLength(1);
    expect(events(h.logger, "gateway.oob.held_notice_failed")).toHaveLength(1);
  });

  it("T-850 C9 createInboxAppender: 등록된 프로젝트만 보관한다", () => {
    const h = assemble();
    const append = createInboxAppender({ projectStore: h.projectStore, missedInbox: h.missedInbox });
    const item = { kind: "cronResult" as const, sessionKey: chatIdToSessionKey(CHAT, "daily"), text: "본문", ts: 1 };
    expect(append("daily", item)).toBe(true);
    expect(append("nowhere", item)).toBe(false);
    expect(h.missedInbox.take("daily")?.items).toEqual([item]);
  });

  it("T-850 C12 조립된 cron 전달: 포트 송신이 실패하면 실제 보관함에 그 잡 프로젝트로 cronResult 한 건", async () => {
    const h = assemble({ binding: "daily", sendFailure: () => apiError(500, "boom") });
    const listeners: Array<(e: RuntimeEvent) => void> = [];
    const appendAfterSessionWork = vi.fn(async () => undefined);
    const cronKey = "project:daily:cron:abc";
    const settleRun = vi.fn();
    wireCronDelivery({
      logger: h.logger,
      locale: "ko",
      runtime: {
        onEvent: (l: (e: RuntimeEvent) => void) => {
          listeners.push(l);
          return () => undefined;
        },
        appendAfterSessionWork,
        clearSessionTranscript: () => undefined,
      },
      sessionStore: {},
      cronScheduler: {
        getJobBySessionKey: (key: string) =>
          key === cronKey ? { id: "cron:abc", name: "브리핑", origin: { channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") } } : undefined,
        settleRun,
        setOnJobRemoved: () => undefined,
        setHeldFailureDelivery: () => undefined, holdForRetry: () => false,
        setMissedRunNotifier: () => undefined,
      },
      deliverNotice: h.notice,
      recheckIdle: () => undefined,
    } as never);
    const ev = (stream: "assistant" | "run.completed"): RuntimeEvent =>
      ({
        runId: "r",
        sessionId: "s",
        sessionKey: cronKey,
        at: "t",
        stream,
        data:
          stream === "assistant"
            ? { phase: "message", attempt: 1, model: "m", text: "결과" }
            : { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
      }) as RuntimeEvent;
    for (const l of listeners) {
      l(ev("assistant"));
      l(ev("run.completed"));
    }
    await vi.waitFor(() => expect(settleRun).toHaveBeenCalledTimes(1));
    const kept = h.missedInbox.take("daily")?.items;
    expect(kept).toHaveLength(1);
    expect(kept?.[0]).toMatchObject({ kind: "cronResult", sessionKey: chatIdToSessionKey(CHAT, "daily"), text: "⏰ [daily] 브리핑\n\n결과" });
    expect(appendAfterSessionWork).not.toHaveBeenCalled();
  });
});

describe("wireCronDelivery — 실패 종류 (T-1973)", () => {
  it("O1 run.failed 의 errorKind 가 조립을 지나 scheduler.settleRun 의 다섯째 인자로 닿는다", async () => {
    const cronKey = "project:daily:cron:abc";
    const listeners: Array<(e: RuntimeEvent) => void> = [];
    const settleRun = vi.fn();
    wireCronDelivery({
      logger: new InMemoryStructuredLogger(),
      locale: "ko",
      runtime: {
        onEvent: (l: (e: RuntimeEvent) => void) => {
          listeners.push(l);
          return () => undefined;
        },
        appendAfterSessionWork: async () => undefined,
        clearSessionTranscript: () => undefined,
      },
      sessionStore: {},
      cronScheduler: {
        getJobBySessionKey: () => ({
          id: "cron:abc",
          name: "수집",
          origin: { channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") },
        }),
        settleRun,
        setOnJobRemoved: () => undefined,
        setHeldFailureDelivery: () => undefined, holdForRetry: () => false,
        setMissedRunNotifier: () => undefined,
      },
      deliverNotice: async () => ({ status: "held" }),
      recheckIdle: () => undefined,
    } as never);
    for (const l of listeners) {
      l({
        runId: "r",
        sessionId: "s",
        sessionKey: cronKey,
        at: "t",
        stream: "run.failed",
        data: { phase: "error", message: "offline", errorKind: "network" },
      } as RuntimeEvent);
    }
    await vi.waitFor(() => expect(settleRun).toHaveBeenCalledTimes(1));
    expect(settleRun).toHaveBeenCalledWith(cronKey, "failed", "offline", undefined, "network");
  });
});

describe("deliverOutOfBand — Telegram 어댑터 없음 (T-1537 OB1)", () => {
  it("OB1 telegram 대상인데 어댑터가 없으면 channel_absent warn 하나와 함께 보관함에 1건 — 잃지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const projectStore = new ProjectStore({ dataDir });
    projectStore.createProject({ name: "daily", tone: "concise and natural." });
    const missedInbox = new MissedInbox({
      projectDir: (id) => projectStore.projectDir(id),
      inboxFile: (id) => projectStore.missedInboxFile(id),
      takenFile: (id) => projectStore.missedInboxTakenFile(id),
      logger,
    });
    const deliver = createOutOfBandDelivery(
      { logger, locale: "ko", projectStore, missedInbox, channels: new Map() },
      { gateway: { get: () => undefined } } as unknown as Parameters<typeof createOutOfBandDelivery>[1],
    );
    const outcome = await originOf(deliver)({ channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, "본문", "cronResult");
    expect(outcome).toEqual({ status: "held" });
    expect(missedInbox.take("daily")?.items).toEqual([expect.objectContaining({ kind: "cronResult", text: "본문" })]);
    expect(logger.snapshot().filter((e) => e.event === "cron.delivery.channel_absent")).toHaveLength(1);
  });
});

describe("보관된 예약 결과의 파일 — 조립 (T-1914)", () => {
  it("T1914 R5 Telegram 전송기가 보관한 예약 결과의 항목에 run 의 파일이 실린다", async () => {
    const h = assemble({ binding: "crawl" });
    const listeners: Array<(e: RuntimeEvent) => void> = [];
    const runtime = {
      onEvent: (l: (e: RuntimeEvent) => void) => {
        listeners.push(l);
        return () => undefined;
      },
      appendAfterSessionWork: vi.fn(async () => undefined),
      clearSessionTranscript: () => undefined,
    };
    const cronKey = "project:daily:cron:abc";
    const settleRun = vi.fn();
    const scheduler = {
      getJobBySessionKey: (key: string) =>
        key === cronKey
          ? { id: "cron:abc", name: "수집", origin: { channelType: "telegram", sessionKey: chatIdToSessionKey(CHAT, "daily") }, firedAtMs: 0 }
          : undefined,
      settleRun,
      setOnJobRemoved: () => undefined,
      setHeldFailureDelivery: () => undefined, holdForRetry: () => false,
      setMissedRunNotifier: () => undefined,
    };
    const shelf = new ScheduledResultFileShelf();
    wireCronDelivery({
      logger: h.logger,
      locale: "ko",
      runtime,
      sessionStore: {},
      cronScheduler: scheduler,
      deliverNotice: h.notice,
      scheduledResultFiles: shelf,
      recheckIdle: () => undefined,
    } as never);
    const file = { path: "/real/daily/report.pdf", name: "report.pdf", kind: "document" as const };
    shelf.attach("r1", file);
    for (const l of listeners) {
      l({ runId: "r1", sessionId: "s", sessionKey: cronKey, at: "t", stream: "assistant", data: { phase: "message", attempt: 1, model: "m", text: "본문" } } as RuntimeEvent);
      l({
        runId: "r1",
        sessionId: "s",
        sessionKey: cronKey,
        at: "t",
        stream: "run.completed",
        data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
      } as RuntimeEvent);
    }
    await vi.waitFor(() => expect(settleRun).toHaveBeenCalledTimes(1));
    expect(h.sent()).toEqual([{ text: HELD_DAILY, sessionKey: chatIdToSessionKey(CHAT, "daily") }]);
    // T-2014 B1: the model wrote this body, so the assembled port marks the kept item.
    const kept = { kind: "cronResult", files: [file], format: "markdown" };
    expect(h.missedInbox.take("daily")?.items).toEqual([expect.objectContaining(kept)]);
    // T-2014 B2: a run that failed leaves sponge's own sentence, with no mark.
    for (const l of listeners) {
      l({ runId: "r2", sessionId: "s", sessionKey: cronKey, at: "t", stream: "run.failed", data: { phase: "error", message: "a*b" } } as RuntimeEvent);
    }
    await vi.waitFor(() => expect(settleRun).toHaveBeenCalledTimes(2));
    const failed = h.missedInbox.take("daily")!.items.at(-1)!;
    expect(failed.text).toContain("a*b");
    expect(failed).not.toHaveProperty("format");
  });
});
