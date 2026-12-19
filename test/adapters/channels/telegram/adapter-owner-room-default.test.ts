/**
 * 묶이지 않은 소유자 1:1 채팅(토픽 없음)의 소유자 알림·보관함 밀어주기가 직접 친 글과 같은 프로젝트의 대화에 기록된다
 * (T-1856, run 20261206_owner-dm-unbound-default §5 C1~C7).
 *
 * 등록부·바인딩은 실제 정책 함수(`resolveChannelProject`·`resolveOriginConversation`)를 가짜 저장소 위에서 돌린다 —
 * 조립이 넘기는 것과 같은 판정이다. "직접 친 글 키" 는 같은 어댑터에서 소유자가 친 메시지가 `pipeline.submit` 에 실은 키다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import type { PollingTimers } from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import { resolveChannelProject, resolveOriginConversation } from "../../../../src/app/projects/binding.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 7731;
const TS = Date.UTC(2026, 11, 6, 0, 0, 0);
const TOPICS_ON = { id: 1, is_bot: true, first_name: "bot", username: "bot", has_topics_enabled: true };

type WatchTransformer = (
  prev: (method: string, payload: unknown, signal?: unknown) => Promise<unknown>,
  method: string,
  payload: unknown,
) => Promise<unknown>;

/** A registry of `names` whose bindings start as `bindings`; `unreadable` makes the project list fail to read. */
function registry(names: string[], bindings: Record<string, string> = {}, unreadable = false) {
  const store = {
    resolveBinding: (key: string) => bindings[key],
    listProjectNames: () =>
      unreadable ? ({ ok: false as const, error: "registry unreadable" } as never) : ({ ok: true as const, value: [...names] } as never),
    setBinding: vi.fn((key: string, project: string) => {
      bindings[key] = project;
      return true;
    }),
  };
  return { store, bindings };
}

function manualTimers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const timers: PollingTimers = {
    set: (fn, ms) => {
      pending.push({ fn, ms });
      return { unref: () => undefined };
    },
  };
  return { timers, pending };
}

/** The adapter as the gateway assembles it, over `reg`: the same routing and the same read-only delivery choice. */
function setup(
  reg: ReturnType<typeof registry>,
  options: { deliveryProject?: false; takeMissed?: (p: string) => MissedNotifications | undefined; recordMissedShown?: (k: string, m: MissedNotifications) => void } = {},
) {
  const { store, bindings } = reg;
  const deliveryProject = vi.fn((key: string) => resolveOriginConversation(store, { bindingKeys: [key] }, true).projectId);
  const t = manualTimers();
  const made = makeAdapter({
    ownerId: OWNER,
    projects: {
      list: () => (store.listProjectNames() as { ok: boolean; value?: string[] }).value ?? [],
      resolve: (key: string) => bindings[key],
      use: () => true,
      create: () => ({ ok: true as const }),
    },
    listBindings: () => ({ ...bindings }),
    routeProject: (key) => {
      const r = resolveChannelProject({ store, channelKey: key, createQuickStart: () => ({ ok: true }) });
      return r.ok ? r.projectId : r.unreadable ? { unreadable: true } : undefined;
    },
    ...(options.deliveryProject === false ? {} : { deliveryProject }),
    ...(options.takeMissed ? { takeMissed: options.takeMissed, putBackMissed: () => true } : {}),
    ...(options.recordMissedShown ? { recordMissedShown: options.recordMissedShown } : {}),
    pollingTimers: t.timers,
  });
  return { ...made, deliveryProject, t };
}

/** The key the next message the owner types in the 1:1 chat with no topic goes to. */
async function typedKey(s: ReturnType<typeof setup>): Promise<string> {
  await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
  return (s.submitSpy.mock.calls.at(-1)![0] as { sessionKey: string }).sessionKey;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Receiving fails once and comes back: the adapter pushes the owner's inbox on the next tick (T-1550). */
async function pushAfterRecovery(s: ReturnType<typeof setup>): Promise<void> {
  const transformer = mockApi.config.use.mock.calls.at(-1)![0] as WatchTransformer;
  await expect(transformer(() => Promise.reject(new Error("socket hang up")), "getUpdates", { timeout: 30 })).rejects.toThrow();
  await transformer(() => Promise.resolve({ ok: true, result: [] }), "getUpdates", { timeout: 30 });
  const push = s.t.pending.find((p) => p.ms === 0)!;
  push.fn();
  await flush();
  await flush();
}

beforeEach(() => {
  botState.handler = null;
  vi.clearAllMocks();
  mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
  mockApi.sendChatAction.mockResolvedValue({});
  mockApi.getMe.mockResolvedValue({ ...TOPICS_ON, has_topics_enabled: false });
  mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
    if (event === "message:text") botState.handler = handler;
  });
  mockBot.start.mockImplementation(({ onStart }: { onStart: () => void }) => {
    onStart();
    return new Promise(() => {});
  });
});
afterEach(() => {
  mockBot.start.mockResolvedValue(undefined);
});

describe("묶이지 않은 소유자 DM 의 소유자 알림 (T-1856)", () => {
  it("T-1856 C1 daily 없는 등록부: 알림 키 = 소유자가 다음에 친 글의 키 = work, 알림은 방을 묶지 않는다", async () => {
    const reg = registry(["work"]);
    const s = setup(reg);
    await s.adapter.start();
    const noticeKey = await s.adapter.notifyOwnerInConversation("알림");
    expect(reg.store.setBinding).not.toHaveBeenCalled();
    expect(reg.bindings[telegramBindingKey(OWNER)]).toBeUndefined();
    expect(noticeKey).toBe(chatIdToSessionKey(OWNER, "work"));
    expect(noticeKey).not.toBe(chatIdToSessionKey(OWNER));
    expect(await typedKey(s)).toBe(noticeKey);
  });

  it("T-1856 C2 기본 선택이 daily 가 아닌 첫 프로젝트일 때 그 프로젝트 키다 — 판정은 방의 binding key 로 불린다", async () => {
    const reg = registry(["beta", "alpha"]);
    const s = setup(reg);
    await s.adapter.start();
    expect(await s.adapter.notifyOwnerInConversation("알림")).toBe(chatIdToSessionKey(OWNER, "beta"));
    expect(s.deliveryProject).toHaveBeenCalledWith(telegramBindingKey(OWNER));
  });

  it("T-1856 C3 묶인 방은 지금과 같다 — 판정이 있든 없든 묶인 프로젝트 키", async () => {
    const withChoice = setup(registry(["daily", "work"], { [telegramBindingKey(OWNER)]: "work" }));
    await withChoice.adapter.start();
    const key = await withChoice.adapter.notifyOwnerInConversation("알림");
    expect(key).toBe(chatIdToSessionKey(OWNER, "work"));
    expect(await typedKey(withChoice)).toBe(key);

    const without = setup(registry(["daily", "work"], { [telegramBindingKey(OWNER)]: "work" }), { deliveryProject: false });
    await without.adapter.start();
    expect(await without.adapter.notifyOwnerInConversation("알림")).toBe(key);
  });

  it("T-1856 C4 등록부를 못 읽으면 판정이 undefined — 지금처럼 기본 키로 보내고 던지지 않는다", async () => {
    const s = setup(registry(["work"], {}, true));
    await s.adapter.start();
    await expect(s.adapter.notifyOwnerInConversation("알림")).resolves.toBe(chatIdToSessionKey(OWNER));
    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER, "알림", { parse_mode: "HTML" });
  });

  it("T-1856 C1 변형 토픽 전송이 실패해 1:1 로 간 알림도 같은 판정의 키다", async () => {
    mockApi.getMe.mockResolvedValue(TOPICS_ON);
    mockApi.createForumTopic.mockRejectedValueOnce(new Error("no topic"));
    const s = setup(registry(["work"]));
    await s.adapter.start();
    expect(await s.adapter.notifyOwnerInConversation("알림", "work")).toBe(chatIdToSessionKey(OWNER, "work"));
  });

  it("T-1856 C6 토픽으로 간 알림은 그 토픽 키 — 방 판정을 부르지 않는다", async () => {
    mockApi.getMe.mockResolvedValue(TOPICS_ON);
    const s = setup(registry(["work"], { [telegramBindingKey(OWNER, 7)]: "work" }));
    await s.adapter.start();
    expect(await s.adapter.notifyOwnerInConversation("알림", "work")).toBe(chatIdToSessionKey(OWNER, "work", 7));
    expect(s.deliveryProject).not.toHaveBeenCalled();
  });
});

describe("묶이지 않은 소유자 DM 의 보관함 밀어주기 (T-1856)", () => {
  const kept = (project: string): MissedNotifications => ({
    items: [{ kind: "cronResult", sessionKey: chatIdToSessionKey(OWNER, project), text: `[${project}] 결과`, ts: TS }],
    dropped: 0,
  });

  function inbox(projects: string[]) {
    const boxes: Record<string, MissedNotifications | undefined> = Object.fromEntries(projects.map((p) => [p, kept(p)]));
    const takeMissed = vi.fn((p: string) => {
      const got = boxes[p];
      delete boxes[p];
      return got;
    });
    const recordMissedShown = vi.fn();
    return { boxes, takeMissed, recordMissedShown };
  }

  it("T-1856 C5 방 대상은 소유자가 다음에 친 글의 키(work)로 꺼내 보여 주고 그 키에 기록한다 — 방을 묶지 않는다", async () => {
    const reg = registry(["work"]);
    const box = inbox(["work"]);
    const s = setup(reg, box);
    await s.adapter.start();
    await pushAfterRecovery(s);
    expect(box.takeMissed).toHaveBeenCalledWith("work");
    expect(box.boxes["work"]).toBeUndefined();
    expect(box.recordMissedShown.mock.calls.map(([key]) => key)).toEqual([chatIdToSessionKey(OWNER, "work")]);
    expect(reg.store.setBinding).not.toHaveBeenCalled();
    expect(await typedKey(s)).toBe(chatIdToSessionKey(OWNER, "work"));
  });

  it("T-1856 C7 등록부를 못 읽으면 방 대상은 기본 키(daily)다", async () => {
    const box = inbox(["daily"]);
    const s = setup(registry(["work"], {}, true), box);
    await s.adapter.start();
    await pushAfterRecovery(s);
    expect(box.takeMissed).toHaveBeenCalledWith("daily");
    expect(box.recordMissedShown.mock.calls.map(([key]) => key)).toEqual([chatIdToSessionKey(OWNER)]);
  });

  it("T-1856 C6 묶인 토픽 대상은 그 토픽 키 그대로, 방 판정은 방 대상 한 번만", async () => {
    mockApi.getMe.mockResolvedValue(TOPICS_ON);
    const box = inbox(["alpha", "work"]);
    const s = setup(registry(["work", "alpha"], { [telegramBindingKey(OWNER, 9)]: "alpha" }), box);
    await s.adapter.start();
    await pushAfterRecovery(s);
    expect(box.recordMissedShown.mock.calls.map(([key]) => key)).toEqual([
      chatIdToSessionKey(OWNER, "alpha", 9),
      chatIdToSessionKey(OWNER, "work"),
    ]);
    expect(s.deliveryProject.mock.calls).toEqual([[telegramBindingKey(OWNER)]]);
  });
});
