import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Locale } from "../../../../src/contracts/config/locale.js";
import type { ChannelAdapter } from "../../../../src/contracts/channels/adapter.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import { TELEGRAM_POLLING_WATCH, assembleTelegram, bindRouteProject, buildProjectNameExtractor } from "../../../../src/entrypoints/gateway/assembly/telegram.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";
import { storeRemoval } from "../../../helpers/project-removal.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";
import { defaultTone } from "../../../../src/core/projects/project-seed-text.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { PROJECT_NAME_EXTRACT_TIMEOUT_MS } from "../../../../src/app/projects/project-name-extractor.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";

/**
 * Telegram 조립이 Gateway 가 정한 언어를 어댑터까지 넘기는지 본다. 어댑터가 실제로 내보내는
 * 문구로 확인한다 — 옵션에 값이 실렸는지가 아니라 화면에 닿았는지다.
 */

type Handler = (ctx: Record<string, unknown>) => Promise<void>;

let messageHandler: Handler | null = null;
const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });

vi.mock("grammy", () => ({
  Bot: vi.fn().mockImplementation(function () { return {
    callbackQuery: vi.fn(),
    on: (event: string, handler: Handler) => {
      if (event === "message:text") messageHandler = handler;
    },
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    catch: vi.fn(),
    api: {
      config: { use: vi.fn() },
      sendMessage,
      editMessageText: vi.fn(),
      sendChatAction: vi.fn(),
      deleteMessage: vi.fn(),
      // Topic mode on, for the cron-result topic delivery (T-196).
      getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true, first_name: "bot", username: "bot", has_topics_enabled: true }),
      createForumTopic: vi.fn().mockResolvedValue({ message_thread_id: 321, name: "p", icon_color: 0 }),
      deleteForumTopic: vi.fn().mockResolvedValue(true),
    },
  }; }),
  InlineKeyboard: vi.fn(),
}));

const OWNER = 6100;
const BLOCKED_GROUP = -6300;

async function assemble(
  locale: Locale,
  token: string | undefined = "bot-test-token",
  ownerCommands: unknown = {},
  // A registry that already has the quick-start project, so a message routes without creating one (T-1400).
  projectStore: unknown = { resolveBinding: () => undefined, listProjectNames: () => ({ ok: true, value: ["daily"] }), setBinding: () => true },
  extra: {
    missedInbox?: unknown;
    recordOutOfBand?: { recordInbox: ReturnType<typeof vi.fn> };
    telegram?: Record<string, unknown>;
    profilesAccessor?: unknown;
  } = {},
) {
  const logger = new InMemoryStructuredLogger();
  const channels = new Map<string, ChannelAdapter>();
  const missedInbox = (extra.missedInbox ?? { take: () => undefined }) as never;
  await assembleTelegram(
    {
      env: { telegramBotToken: token } as never,
      logger,
      spongeConfig: { channels: { telegram: { ownerId: OWNER, ...extra.telegram } } },
      injectionScan: undefined,
      gatewayWorkingDir: "/tmp/sponge-work",
      locale,
      // The foundation's config path; nothing in these cases writes the file.
      configPath: "/tmp/sponge-work/sponge.config.json",
      runtime: new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger }),
      channels: channels as never,
      sessionExecutor: { execute: vi.fn() } as never,
      ownerCommands: ownerCommands as never,
      projectStore: projectStore as never,
      turnPictures: { save: vi.fn() } as never,
      receivedFiles: { save: vi.fn() } as never,
      builtinSkillService: { isTurnedOff: async () => false } as never,
      missedInbox,
      // The assembly builds this one delivery (`assembleState`); here it is bound to the case's inbox the same way.
      deliverMissed: createMissedDelivery(missedInbox, new CommandLaneRegistry()),
      recordOutOfBand: (extra.recordOutOfBand ?? { recordInbox: vi.fn() }) as never,
      profilesAccessor: (extra.profilesAccessor ?? {}) as never,
      prompts: realPrompts(),
      router: { execute: vi.fn() } as never,
      resolveDefaultModel: undefined,
    },
  );
  return { channels, logger };
}

async function blockedNotice(): Promise<string> {
  await messageHandler!({
    chat: { id: BLOCKED_GROUP, type: "group" },
    from: { id: OWNER },
    message: { message_id: 1, text: "hello" },
  });
  return String(sendMessage.mock.calls.at(-1)?.[1]);
}

beforeEach(() => {
  messageHandler = null;
  sendMessage.mockClear();
});

describe("assembleTelegram — 정해진 언어를 어댑터에 넘긴다", () => {
  it.each(["en", "ko"] as const)("T8 locale 이 %s 면 차단 안내가 그 언어로 나간다", async (locale) => {
    const { channels } = await assemble(locale);
    expect(channels.has("telegram")).toBe(true);

    const notice = await blockedNotice();
    expect(notice).toBe(telegramText(locale).blockedChatNotice(BLOCKED_GROUP));
    expect(/[가-힣]/.test(notice)).toBe(locale === "ko");
  });

  it("토큰이 없으면 어댑터를 만들지 않는다", async () => {
    const { channels } = await assemble("en", "");
    expect(channels.size).toBe(0);
    expect(messageHandler).toBeNull();
  });
});

describe("assembleTelegram — inlineButtons 는 경계 파서를 거친다 (T-279)", () => {
  const invalid = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "telegram.inline_buttons.invalid");

  it.each([undefined, "on", "off", "dm", "all"])("IB-05 %j 는 경고 없이 조립된다", async (value) => {
    const { channels, logger } = await assemble("ko", "bot-test-token", {}, undefined, {
      telegram: value === undefined ? {} : { inlineButtons: value },
    });
    expect(channels.has("telegram")).toBe(true);
    expect(invalid(logger)).toHaveLength(0);
  });

  it("IB-06 알 수 없는 값은 경고 한 건을 남기고 조립은 계속된다", async () => {
    const { channels, logger } = await assemble("ko", "bot-test-token", {}, undefined, { telegram: { inlineButtons: "yes" } });
    expect(channels.has("telegram")).toBe(true);
    expect(invalid(logger)).toHaveLength(1);
    expect(invalid(logger)[0]?.level).toBe("warn");
  });
});

describe("assembleTelegram — allowedChatIds 는 경계 파서를 거친다 (옛 TC-TG-25 액션 3)", () => {
  const invalid = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "telegram.admission.invalid_allowlist");

  it("AL-01 문자열로 적은 그룹 ID 목록은 통째로 버려진다 — 기동 경고 1건, 그 그룹은 차단 안내를 받는다", async () => {
    const { channels, logger } = await assemble("ko", "bot-test-token", {}, undefined, {
      telegram: { allowedChatIds: [String(BLOCKED_GROUP)] },
    });
    expect(channels.has("telegram")).toBe(true);
    expect(invalid(logger)).toHaveLength(1);
    expect(invalid(logger)[0]?.level).toBe("warn");
    expect(await blockedNotice()).toBe(telegramText("ko").blockedChatNotice(BLOCKED_GROUP));
  });

  it("AL-02 정수로 적은 목록은 경고 없이 조립된다", async () => {
    const { logger } = await assemble("ko", "bot-test-token", {}, undefined, {
      telegram: { allowedChatIds: [BLOCKED_GROUP] },
    });
    expect(invalid(logger)).toHaveLength(0);
  });
});

describe("assembleTelegram — 소유자 명령은 Gateway 가 만든 서비스 그대로 (명령 통합 R-3)", () => {
  it("어댑터의 /bypass 가 주입한 서비스 인스턴스를 부른다 — RPC 핸들러와 같은 인스턴스", async () => {
    const getBypass = vi.fn(() => ({ ok: true, on: false, text: "SERVICE-TEXT" }));
    // The adapter reaches a parsed command through `dispatch`; the fake forwards it like the real service does.
    const dispatch = vi.fn(async () => getBypass());
    const service = { available: { grants: true, bypass: true, structure: true, project: true }, getBypass, dispatch };
    await assemble("ko", "bot-test-token", service);
    await messageHandler!({
      chat: { id: OWNER, type: "private" },
      from: { id: OWNER },
      message: { message_id: 1, text: "/bypass" },
    });
    expect(getBypass).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls.at(-1)?.[1])).toBe("SERVICE-TEXT");
  });
});

describe("assembleTelegram — 토픽 모드는 프로젝트 저장소의 바인딩을 쓴다 (T-164 E1)", () => {
  it("지워진 토픽의 바인딩 정리가 store.clearBinding 까지 닿는다", async () => {
    const bindings: Record<string, string> = {
      [`telegram:dm:${OWNER}:topic:374`]: "a",
      [`telegram:dm:${OWNER}:topic:377`]: "b",
    };
    const store = {
      listProjectNames: () => ({ ok: true, value: ["a", "b"] }),
      resolveBinding: vi.fn((key: string) => bindings[key]),
      setBinding: (key: string, name: string) => ((bindings[key] = name), true),
      createProject: () => ({ ok: true }),
      deleteProject: () => ({ ok: true }),
      listBindings: vi.fn(() => ({ ...bindings })),
      clearBinding: vi.fn((key: string) => {
        delete bindings[key];
      }),
    };
    const service = new OwnerCommandService({ locale: "ko", projects: store as never, removeProject: storeRemoval(store as never) });
    sendMessage.mockImplementation(async (...args: unknown[]) => {
      if ((args[2] as { message_thread_id?: number } | undefined)?.message_thread_id === 377) {
        throw Object.assign(new Error("gone"), { error_code: 400, description: "Bad Request: message thread not found" });
      }
      return { message_id: 1 };
    });
    await assemble("ko", "bot-test-token", service, store);
    await messageHandler!({
      chat: { id: OWNER, type: "private" },
      from: { id: OWNER },
      message: { message_id: 1, text: "/project use b", is_topic_message: true, message_thread_id: 374 },
    });
    expect(store.listBindings).toHaveBeenCalled();
    expect(store.clearBinding).toHaveBeenCalledExactlyOnceWith(`telegram:dm:${OWNER}:topic:377`);
    sendMessage.mockReset();
    sendMessage.mockResolvedValue({ message_id: 1 });
  });
});

describe("assembleTelegram — 보여 준 보관분은 기록기로 (T-232)", () => {
  it("OOB-W-15 /project use 로 꺼내 보여 준 보관분이 Gateway 기록기의 recordInbox 에 그 채팅 키로 닿는다", async () => {
    const bindings: Record<string, string> = {};
    const store = {
      listProjectNames: () => ({ ok: true, value: ["a", "b"] }),
      resolveBinding: (key: string) => bindings[key],
      setBinding: (key: string, name: string) => ((bindings[key] = name), true),
      createProject: () => ({ ok: true }),
      deleteProject: () => ({ ok: true }),
      listBindings: () => ({ ...bindings }),
      clearBinding: (key: string) => {
        delete bindings[key];
      },
    };
    const kept = { items: [{ kind: "securityAlert", sessionKey: "project:b:cli:main", text: "⚠️ 경고", ts: 1 }], dropped: 0 };
    const take = vi.fn((projectId: string) => (projectId === "b" ? kept : undefined));
    const recordOutOfBand = { recordInbox: vi.fn() };
    const confirmTaken = vi.fn();
    const service = new OwnerCommandService({ locale: "ko", projects: store as never, removeProject: storeRemoval(store as never) });
    await assemble("ko", "bot-test-token", service, store, { missedInbox: { take, confirmTaken }, recordOutOfBand });
    await messageHandler!({
      chat: { id: OWNER, type: "private" },
      from: { id: OWNER },
      message: { message_id: 1, text: "/project use b" },
    });
    expect(take).toHaveBeenCalledExactlyOnceWith("b");
    expect(recordOutOfBand.recordInbox).toHaveBeenCalledExactlyOnceWith(chatIdToSessionKey(OWNER, "b"), kept);
    // Sent in full, so the inbox lets the taken items go (T-1229).
    expect(confirmTaken).toHaveBeenCalledExactlyOnceWith("b");
  });
});

describe("assembleTelegram — 보관함 전달은 createMissedDelivery 하나로 (T-1240)", () => {
  it("W1 Telegram 전달 성공 1회에 전달 확인 1회·대화 기록 1회, 되넣기 0회", async () => {
    const bindings: Record<string, string> = {};
    const store = {
      listProjectNames: () => ({ ok: true, value: ["a", "b"] }),
      resolveBinding: (key: string) => bindings[key],
      setBinding: (key: string, name: string) => ((bindings[key] = name), true),
      createProject: () => ({ ok: true }),
      deleteProject: () => ({ ok: true }),
      listBindings: () => ({ ...bindings }),
      clearBinding: (key: string) => {
        delete bindings[key];
      },
    };
    const kept = { items: [{ kind: "notice", sessionKey: "project:b:cli:main", text: "알림", ts: 1 }], dropped: 0 };
    const take = vi.fn((projectId: string) => (projectId === "b" ? kept : undefined));
    const confirmTaken = vi.fn();
    const putBack = vi.fn(() => true);
    const recordOutOfBand = { recordInbox: vi.fn() };
    const service = new OwnerCommandService({ locale: "ko", projects: store as never, removeProject: storeRemoval(store as never) });
    await assemble("ko", "bot-test-token", service, store, { missedInbox: { take, confirmTaken, putBack }, recordOutOfBand });
    await messageHandler!({
      chat: { id: OWNER, type: "private" },
      from: { id: OWNER },
      message: { message_id: 1, text: "/project use b" },
    });
    expect(confirmTaken).toHaveBeenCalledTimes(1);
    expect(recordOutOfBand.recordInbox).toHaveBeenCalledTimes(1);
    expect(putBack).not.toHaveBeenCalled();
  });
});

describe("assembleTelegram — 예약 결과가 만든 토픽의 바인딩 (T-196)", () => {
  it("T-196 TT13 토픽을 만들면 그 토픽 키가 프로젝트 저장소에 바인딩된다", async () => {
    const dataDir = makeTempDir("sponge-tg-assembly-");
    try {
      const projectStore = new ProjectStore({ dataDir });
      projectStore.createProject({ name: "p", tone: "concise and natural." });
      const { channels } = await assemble("ko", "bot-test-token", {}, projectStore);
      const adapter = channels.get("telegram") as unknown as {
        deliverToProjectTopic(chatId: number, project: string, text: string): Promise<string>;
      };
      expect(await adapter.deliverToProjectTopic(OWNER, "p", "본문")).toBe("sent");
      expect(projectStore.resolveBinding(telegramBindingKey(OWNER, 321))).toBe("p");
      expect(sendMessage.mock.calls.at(-1)?.[2]).toMatchObject({ message_thread_id: 321 });
    } finally {
      cleanupDir(dataDir);
    }
  });
});

/** The command service the Gateway assembly builds, over a real store: the quick start creates through it. */
function quickStartService(store: ProjectStore) {
  const logger = new InMemoryStructuredLogger();
  const onProjectCreated = vi.fn();
  const service = new OwnerCommandService({ locale: "ko", logger, projects: store, onProjectCreated, removeProject: storeRemoval(store) });
  const creations = () => logger.snapshot().filter((e) => e.event === "gateway.project.new");
  return { service, onProjectCreated, creations };
}

describe("assembleTelegram — 바인딩 없는 방의 첫 메시지는 CLI 와 같은 정책으로 프로젝트를 정한다 (T-1400)", () => {
  it("T-1400 프로젝트 0개 Gateway: 소유자 DM 첫 메시지가 daily 를 만들고 그 방을 묶은 뒤 daily 키로 run", async () => {
    const dataDir = makeTempDir("sponge-tg-route-");
    try {
      const projectStore = new ProjectStore({ dataDir });
      const profilesAccessor = { getProfiles: vi.fn().mockResolvedValue({ profiles: [], defaultModelMismatch: { matched: true } }) };
      const { service, onProjectCreated, creations } = quickStartService(projectStore);
      const { channels } = await assemble("ko", "bot-test-token", service, projectStore, { profilesAccessor });
      const adapter = channels.get("telegram") as unknown as { pipeline: { submit(...args: unknown[]): unknown } };
      const submit = vi.spyOn(adapter.pipeline, "submit").mockImplementation(() => undefined);
      await messageHandler!({ chat: { id: OWNER, type: "private" }, from: { id: OWNER }, message: { message_id: 1, text: "안녕" } });
      expect(projectStore.listProjectNames()).toEqual({ ok: true, value: ["daily"] });
      expect(projectStore.resolveBinding(telegramBindingKey(OWNER))).toBe("daily");
      expect((submit.mock.calls[0]?.[0] as { sessionKey: string }).sessionKey).toBe(chatIdToSessionKey(OWNER, "daily"));
      // T-1565: the same follow-up, log and default tone as every other creation.
      expect(onProjectCreated.mock.calls).toEqual([["daily"]]);
      expect(creations()).toHaveLength(1);
      expect(creations()[0]).toMatchObject({ channelKey: telegramBindingKey(OWNER), described: false });
      expect(readFileSync(path.join(projectStore.projectDir("daily"), "PROJECT.md"), "utf-8")).toContain(`Tone: ${defaultTone("ko")}`);
    } finally {
      cleanupDir(dataDir);
    }
  });

  it("T-1565 허용 그룹에서 소유자 아닌 보낸이의 첫 메시지도 daily 를 만든다 — 호출자 판정 없음, 두 번째는 다시 만들지 않는다", async () => {
    const dataDir = makeTempDir("sponge-tg-route-");
    try {
      const group = -6400;
      const projectStore = new ProjectStore({ dataDir });
      const profilesAccessor = { getProfiles: vi.fn().mockResolvedValue({ profiles: [], defaultModelMismatch: { matched: true } }) };
      const { service, onProjectCreated, creations } = quickStartService(projectStore);
      const { channels, logger } = await assemble("ko", "bot-test-token", service, projectStore, {
        profilesAccessor,
        telegram: { allowedChatIds: [group] },
      });
      const adapter = channels.get("telegram") as unknown as { pipeline: { submit(...args: unknown[]): unknown } };
      const submit = vi.spyOn(adapter.pipeline, "submit").mockImplementation(() => undefined);
      for (const messageId of [1, 2]) {
        await messageHandler!({ chat: { id: group, type: "group" }, from: { id: OWNER + 1 }, message: { message_id: messageId, text: "안녕" } });
      }
      expect(submit).toHaveBeenCalled();
      expect(projectStore.listProjectNames()).toEqual({ ok: true, value: ["daily"] });
      expect(projectStore.resolveBinding(telegramBindingKey(group))).toBe("daily");
      expect(onProjectCreated).toHaveBeenCalledTimes(1);
      expect(creations()).toHaveLength(1);
      expect(logger.snapshot().filter((e) => e.event === "telegram.project.route_failed")).toHaveLength(0);
    } finally {
      cleanupDir(dataDir);
    }
  });
});

describe("assembleTelegram — 묶이지 않은 소유자 DM 의 알림은 직접 친 글과 같은 기본 선택을 읽기만 한다 (T-1856)", () => {
  type OwnerNotify = { notifyOwnerInConversation(text: string, projectId?: string): Promise<string | undefined> };

  it("T-1856 C8 daily 없는 등록부: 알림 키가 work 키이고 방은 묶이지 않는다 — 이어 친 글도 같은 키", async () => {
    const setBinding = vi.fn(() => true);
    const projectStore = { resolveBinding: () => undefined, listProjectNames: () => ({ ok: true, value: ["work"] }), setBinding };
    const profilesAccessor = { getProfiles: vi.fn().mockResolvedValue({ profiles: [], defaultModelMismatch: { matched: true } }) };
    const { channels } = await assemble("ko", "bot-test-token", {}, projectStore, { profilesAccessor });
    const adapter = channels.get("telegram") as unknown as OwnerNotify & { pipeline: { submit(...args: unknown[]): unknown } };
    const key = await adapter.notifyOwnerInConversation("알림");
    expect(key).toBe(chatIdToSessionKey(OWNER, "work"));
    expect(setBinding).not.toHaveBeenCalled();
    const submit = vi.spyOn(adapter.pipeline, "submit").mockImplementation(() => undefined);
    await messageHandler!({ chat: { id: OWNER, type: "private" }, from: { id: OWNER }, message: { message_id: 1, text: "안녕" } });
    expect((submit.mock.calls[0]?.[0] as { sessionKey: string }).sessionKey).toBe(key);
  });

  it("T-1856 C8 등록부를 못 읽으면 지금처럼 기본 키", async () => {
    const projectStore = { resolveBinding: () => undefined, listProjectNames: () => ({ ok: false, error: "unreadable" }), setBinding: vi.fn() };
    const { channels } = await assemble("ko", "bot-test-token", {}, projectStore);
    const adapter = channels.get("telegram") as unknown as OwnerNotify;
    expect(await adapter.notifyOwnerInConversation("알림")).toBe(chatIdToSessionKey(OWNER));
  });
});

describe("bindRouteProject — Telegram 의 방 프로젝트 정책 (T-1400)", () => {
  it("T-1400 프로젝트 0개: daily 를 만들고 묶어 돌려준다", () => {
    const dataDir = makeTempDir("sponge-tg-route-");
    try {
      const store = new ProjectStore({ dataDir });
      const { service } = quickStartService(store);
      const route = bindRouteProject(store, new InMemoryStructuredLogger(), (key) => service.createQuickStartProject(key));
      expect(route("telegram:dm:1")).toBe("daily");
      expect(store.listProjectNames()).toEqual({ ok: true, value: ["daily"] });
      expect(store.resolveBinding("telegram:dm:1")).toBe("daily");
    } finally {
      cleanupDir(dataDir);
    }
  });

  it("T-1400 daily 없이 alpha 만 있으면 alpha 로 묶고 daily 는 만들지 않는다 (D7)", () => {
    const dataDir = makeTempDir("sponge-tg-route-");
    try {
      const store = new ProjectStore({ dataDir });
      store.createProject({ name: "alpha", tone: "concise and natural." });
      const { service, onProjectCreated } = quickStartService(store);
      const route = bindRouteProject(store, new InMemoryStructuredLogger(), (key) => service.createQuickStartProject(key));
      expect(route("telegram:dm:1")).toBe("alpha");
      expect(store.resolveBinding("telegram:dm:1")).toBe("alpha");
      expect(store.listProjectNames()).toEqual({ ok: true, value: ["alpha"] });
      expect(onProjectCreated).not.toHaveBeenCalled();
    } finally {
      cleanupDir(dataDir);
    }
  });

  it("T-1400 퀵 생성이 거부되면 undefined 를 돌려주고 telegram.project.route_failed 경고를 사유와 함께 1건 남긴다", () => {
    const store = {
      resolveBinding: () => undefined,
      listProjectNames: () => ({ ok: true as const, value: [] }),
      setBinding: vi.fn(() => true),
    };
    const logger = new InMemoryStructuredLogger();
    const route = bindRouteProject(store, logger, () => ({ ok: false, exists: false, reason: "disk full" }));
    expect(route("telegram:dm:1")).toBeUndefined();
    const warned = logger.snapshot().filter((r) => r.event === "telegram.project.route_failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ channelKey: "telegram:dm:1", reason: "disk full" });
    expect(store.setBinding).not.toHaveBeenCalled();
  });

  it("B19 T-1682 R1 프로젝트 목록을 못 읽으면 만들지 않고 { unreadable: true } 와 route_failed 경고 1건", () => {
    const store = {
      resolveBinding: () => undefined,
      listProjectNames: () => ({ ok: false as const, reason: "broken" }),
      setBinding: vi.fn(() => true),
    };
    const logger = new InMemoryStructuredLogger();
    const createQuickStart = vi.fn(() => ({ ok: true as const }));
    const route = bindRouteProject(store, logger, createQuickStart);
    expect(route("telegram:dm:1")).toEqual({ unreadable: true });
    expect(createQuickStart).not.toHaveBeenCalled();
    expect(store.setBinding).not.toHaveBeenCalled();
    const warned = logger.snapshot().filter((r) => r.event === "telegram.project.route_failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ channelKey: "telegram:dm:1", reason: "project registry unreadable" });
  });
});

describe("buildProjectNameExtractor — 빈 토픽의 이름 추출기 조립 (T-817 TC16)", () => {
  it("TC16 기본 프로필이 있으면 추출기를 만들고, 그 provider·model 로 도구 없이 한 번 부른다", async () => {
    const execute = vi.fn().mockResolvedValue({ assistantText: '{"name":"블로그"}' });
    const extractor = buildProjectNameExtractor({
      prompts: realPrompts(),
      router: { execute } as never,
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "m-1" }),
      logger: new InMemoryStructuredLogger(),
    });
    expect(extractor).toBeDefined();
    expect(await extractor!.extract("블로그 만들어줘")).toEqual({ kind: "named", name: "블로그" });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![0]).toMatchObject({ provider: "anthropic", model: "m-1", toolsDisabled: true });
  });

  it("W-5 (T-1515) 이름 추출 호출의 제한시간이 조립이 넘긴 깨어남 신호로 걸린다", async () => {
    const timeouts: number[] = [];
    const wakeSignal: AwakeTimer = { awakeTimeout: (ms) => (timeouts.push(ms), () => undefined) };
    const extractor = buildProjectNameExtractor({
      prompts: realPrompts(),
      router: { execute: vi.fn().mockResolvedValue({ assistantText: '{"name":"블로그"}' }) } as never,
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "m-1" }),
      logger: new InMemoryStructuredLogger(),
      wakeSignal: wakeSignal as never,
    });
    await extractor!.extract("블로그 만들어줘");
    expect(timeouts).toEqual([PROJECT_NAME_EXTRACT_TIMEOUT_MS]);
  });

  it("TC16 기본 프로필이 없으면(키 없음) 추출기를 만들지 않는다", () => {
    const extractor = buildProjectNameExtractor({
      prompts: realPrompts(),
      router: { execute: vi.fn() } as never,
      resolveDefaultModel: undefined,
      logger: new InMemoryStructuredLogger(),
    });
    expect(extractor).toBeUndefined();
  });
});

describe("assembleTelegram — 폴링 재시작 정책 (T-1204)", () => {
  it("TUR-30 조립이 어댑터에 재시작 정책을 넘긴다", async () => {
    const { channels } = await assemble("ko");
    const adapter = channels.get("telegram") as unknown as { polling: { deps: { policy: unknown } } };
    expect(adapter.polling.deps.policy).toEqual({ maxRestarts: 5, baseDelayMs: 5_000, maxDelayMs: 300_000 });
  });

  it("TUR-31 조립이 어댑터에 받아오기 감시 값을 넘긴다 (T-1395)", async () => {
    const { channels } = await assemble("ko");
    const adapter = channels.get("telegram") as unknown as { polling: { deps: { slowBatchMs: unknown } } };
    expect(adapter.polling.deps.slowBatchMs).toBe(60_000);
    expect(TELEGRAM_POLLING_WATCH).toEqual({ marginMs: 15_000, slowBatchMs: 60_000 });
  });
});
