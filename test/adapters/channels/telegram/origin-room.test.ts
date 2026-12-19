/**
 * Telegram 의 원점 방 전달 (T-1537) — 키에서 방을 복원하고, 앱의 라우팅을 그 방에 돌리고, 지운 토픽이면 한 번만
 * 방으로 다시 라우팅한다. 보관·알림 판정은 라우팅(앱) 몫이라 여기서는 가짜 라우팅으로 순서·횟수·놓인 키만 본다.
 * 실제 저장소와 맞물린 동작은 `out-of-band.test.ts`(T-198·T-229 묶음)가 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { routeTelegramOrigin, type TelegramOriginParts } from "../../../../src/adapters/channels/telegram/origin-room.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import type { OriginRoom, OriginRouting } from "../../../../src/contracts/channels/capabilities.js";

const CHAT = 4242;
const TOPIC = 7;
const DELETED = new Error("thread not found");

function parts(opts: { failFor?: (key: string, body: string, attempt: number) => unknown; deleted?: boolean } = {}) {
  const calls: string[] = [];
  let attempt = 0;
  const sendTo = vi.fn<TelegramOriginParts["sendTo"]>(async (key, body) => {
    attempt += 1;
    calls.push(`send ${key} ${body}`);
    const failure = opts.failFor?.(key, body, attempt);
    if (failure !== undefined) throw failure;
  });
  const forgetDeletedTopic = vi.fn((chatId: number, topicId: number, err: unknown) => {
    calls.push(`forget ${chatId} ${topicId}`);
    return opts.deleted === true && err === DELETED;
  });
  const deliverToProjectTopic = vi.fn(async (_chatId: number, _project: string, _text: string, onSent?: (topicId: number) => void) => {
    onSent?.(500);
    return "sent" as const;
  });
  return { calls, sendTo, forgetDeletedTopic, deliverToProjectTopic, parts: { sendTo, forgetDeletedTopic, deliverToProjectTopic } };
}

/** A routing that sends `body` once to the room it is given, and records each room it saw. */
function routing(body: (room: OriginRoom, call: number) => Promise<void>) {
  const rooms: OriginRoom[] = [];
  const onRerouted = vi.fn<NonNullable<OriginRouting["onRerouted"]>>();
  const route = vi.fn(async (room: OriginRoom) => {
    rooms.push(room);
    await body(room, rooms.length);
  });
  return { rooms, route, onRerouted, routing: { route, onRerouted } };
}

describe("routeTelegramOrigin (T-1537)", () => {
  it("O1 Telegram 키로 읽히지 않는 키는 동기 undefined — 송신·라우팅 0회", () => {
    const p = parts();
    const r = routing(async (room) => room.send("본문"));
    expect(routeTelegramOrigin(p.parts, "project:daily:cli:main", "본문", r.routing)).toBeUndefined();
    expect(p.sendTo).not.toHaveBeenCalled();
    expect(r.route).not.toHaveBeenCalled();
  });

  it("O2 방 키에 본문을 보내면 놓인 키는 그 방 키, 바인딩 키는 방 하나·프로젝트 토픽 경로가 열린다", async () => {
    const p = parts();
    const key = chatIdToSessionKey(CHAT, "daily");
    const r = routing(async (room) => room.send("본문"));
    await expect(routeTelegramOrigin(p.parts, key, "본문", r.routing)).resolves.toBe(key);
    expect(p.sendTo.mock.calls).toEqual([[key, "본문"]]);
    expect(r.rooms[0]?.bindingKeys).toEqual([telegramBindingKey(CHAT)]);
    expect(r.rooms[0]?.toProjectTopic).toBeTypeOf("function");
  });

  it("O3 안내 문구만 보내면 놓인 키 없음", async () => {
    const p = parts();
    const r = routing(async (room) => room.send("📬 안내"));
    await expect(routeTelegramOrigin(p.parts, chatIdToSessionKey(CHAT, "daily"), "본문", r.routing)).resolves.toBeUndefined();
    expect(p.sendTo).toHaveBeenCalledTimes(1);
  });

  it("O4 프로젝트 토픽으로 본문이 가면 놓인 키는 onSent 의 토픽으로 만든 키 · 토픽 키의 방에는 토픽 경로가 없다", async () => {
    const p = parts();
    const r = routing(async (room) => {
      await room.toProjectTopic?.("crawl", "본문");
    });
    await expect(routeTelegramOrigin(p.parts, chatIdToSessionKey(CHAT, "daily"), "본문", r.routing)).resolves.toBe(
      chatIdToSessionKey(CHAT, "crawl", 500),
    );
    const topic = routing(async () => undefined);
    await routeTelegramOrigin(p.parts, chatIdToSessionKey(CHAT, "daily", TOPIC), "본문", topic.routing);
    expect(topic.rooms[0]?.bindingKeys).toEqual([telegramBindingKey(CHAT, TOPIC), telegramBindingKey(CHAT)]);
    expect(topic.rooms[0]?.toProjectTopic).toBeUndefined();
  });

  it("O5 토픽 키의 본문이 지운 토픽에 막히면 실패 → forget 1회 → 방 기준 라우팅 1회, 알림 1회", async () => {
    const topicKey = chatIdToSessionKey(CHAT, "daily", TOPIC);
    const p = parts({ deleted: true, failFor: (key) => (key === topicKey ? DELETED : undefined) });
    const r = routing(async (room) => room.send("본문"));
    const roomKey = chatIdToSessionKey(CHAT, "daily");
    await expect(routeTelegramOrigin(p.parts, topicKey, "본문", r.routing)).resolves.toBe(roomKey);
    expect(p.calls).toEqual([`send ${topicKey} 본문`, `forget ${CHAT} ${TOPIC}`, `send ${roomKey} 본문`]);
    expect(r.route).toHaveBeenCalledTimes(2);
    expect(r.rooms[1]?.bindingKeys).toEqual([telegramBindingKey(CHAT)]);
    expect(r.onRerouted.mock.calls).toEqual([["result", "daily"]]);
  });

  it("O6 안내만 지운 토픽에 막히면 안내만 방으로 — 다시 라우팅하지 않는다", async () => {
    const topicKey = chatIdToSessionKey(CHAT, "daily", TOPIC);
    const p = parts({ deleted: true, failFor: (key) => (key === topicKey ? DELETED : undefined) });
    const r = routing(async (room) => room.send("📬 안내"));
    await expect(routeTelegramOrigin(p.parts, topicKey, "본문", r.routing)).resolves.toBeUndefined();
    expect(p.calls).toEqual([`send ${topicKey} 📬 안내`, `forget ${CHAT} ${TOPIC}`, `send ${chatIdToSessionKey(CHAT, "daily")} 📬 안내`]);
    expect(r.route).toHaveBeenCalledTimes(1);
    expect(r.onRerouted.mock.calls).toEqual([["notice", "daily"]]);
  });

  it("O7 다시 라우팅의 송신도 실패하면 그 실패를 던지고 세 번째 시도는 없다", async () => {
    const second = new Error("network");
    const p = parts({ deleted: true, failFor: (_key, _body, attempt) => (attempt === 1 ? DELETED : second) });
    const r = routing(async (room) => room.send("본문"));
    await expect(routeTelegramOrigin(p.parts, chatIdToSessionKey(CHAT, "daily", TOPIC), "본문", r.routing)).rejects.toBe(second);
    expect(p.sendTo).toHaveBeenCalledTimes(2);
    expect(p.forgetDeletedTopic).toHaveBeenCalledTimes(1);
  });

  it("O8 지운 토픽이 아닌 실패는 그대로 던지고 다시 라우팅하지 않는다", async () => {
    const other = new Error("forbidden");
    const p = parts({ deleted: true, failFor: () => other });
    const r = routing(async (room) => room.send("본문"));
    await expect(routeTelegramOrigin(p.parts, chatIdToSessionKey(CHAT, "daily", TOPIC), "본문", r.routing)).rejects.toBe(other);
    expect(r.route).toHaveBeenCalledTimes(1);
    expect(r.onRerouted).not.toHaveBeenCalled();
  });

  it("O9 토픽 없는 키의 실패는 지운 토픽 정리를 부르지 않는다", async () => {
    const p = parts({ deleted: true, failFor: () => DELETED });
    const r = routing(async (room) => room.send("본문"));
    await expect(routeTelegramOrigin(p.parts, chatIdToSessionKey(CHAT, "daily"), "본문", r.routing)).rejects.toBe(DELETED);
    expect(p.forgetDeletedTopic).not.toHaveBeenCalled();
  });
});
