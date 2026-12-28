/**
 * Telegram 토픽 모드(T-164) 테스트용 대역.
 *
 * 바인딩은 메모리 맵(`registry.lastProject` 와 같은 모양), 서비스는 실제 `OwnerCommandService` 를 그 맵 위에 올린다 —
 * 권한·존재 판정은 진짜 서비스가 한다. Telegram API 는 호출을 기록하는 가짜다: `createForumTopic` 은 100 부터 차례로
 * thread id 를 준다. 실패를 넣고 싶은 테스트는 `api.<method>.mockRejectedValueOnce(...)` 로 바꾼다.
 */
import { vi } from "vitest";
import { deliveryFromFakes } from "./missed-delivery-fakes.js";
import { OwnerCommandService, type OwnerCommandProjects } from "../../src/app/commands/owner-command-service.js";
import type { OwnerCommandCaller } from "../../src/contracts/commands/owner-commands.js";
import { TelegramOwnerCommands } from "../../src/adapters/channels/telegram/owner-command-handler.js";
import { TelegramProjectTopics } from "../../src/adapters/channels/telegram/project-topics.js";
import { TelegramHeldTurns } from "../../src/adapters/channels/telegram/held-turns.js";
import { TelegramSender } from "../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import type { MissedNotifications } from "../../src/contracts/gateway/missed-notifications.js";
import type { SkillDraftAdmin } from "../../src/contracts/skills/draft-admin.js";
import { storeRemoval } from "./project-removal.js";
import type { ProjectNameExtraction, ProjectNameExtractor } from "../../src/contracts/projects/project-name.js";

/** 가짜 이름 추출 포트 — 부를 때마다 `answers` 를 차례로 준다(다 쓰면 마지막 값). 받은 메시지는 `calls` 에. */
export function fakeExtractor(...answers: ProjectNameExtraction[]): ProjectNameExtractor & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    extract: vi.fn(async (message: string): Promise<ProjectNameExtraction> => {
      calls.push(message);
      return answers[Math.min(calls.length - 1, answers.length - 1)] ?? { kind: "none" };
    }),
  };
}

export const TOPIC_CHAT = 8655;

export const OWNER: OwnerCommandCaller = { source: "channel-message", trust: { reach: "owner-only", trust: "live-owner" } };

/** Telegram 이 지운 토픽으로 보낼 때 돌려준 오류(2026-10-23 실측)와 같은 모양. */
export function threadNotFound(): Error {
  return Object.assign(new Error("Call to 'sendMessage' failed! (400: Bad Request: message thread not found)"), {
    error_code: 400,
    description: "Bad Request: message thread not found",
  });
}

export function apiError(code: number, description: string): Error {
  return Object.assign(new Error(description), { error_code: code, description });
}

export function makeTopicHarness(options: {
  projects: string[];
  bindings?: Record<string, string>;
  inlineButtons?: "on" | "off";
  takeMissed?: (projectId: string) => MissedNotifications | undefined;
  recordMissedShown?: (sessionKey: string, missed: MissedNotifications) => void;
  /** 빈 토픽의 이름 추출 포트(T-817). 생략하면 주입하지 않는다(추출기 없음). */
  extractProjectName?: ProjectNameExtractor;
  /** 버튼 만료용 시계. 생략하면 시스템 시계. */
  nowMs?: () => number;
  /** `/skills` 와 초안 버튼 뒤의 초안 서비스. 생략하면 이 게이트웨이는 `/skills` 를 내지 않는다. */
  skills?: SkillDraftAdmin;
}) {
  const bindings: Record<string, string> = { ...(options.bindings ?? {}) };
  const projectNames = [...options.projects];
  let nextTopic = 100;
  const api = {
    sendMessage: vi.fn(async (..._args: unknown[]) => ({ message_id: 1 })),
    editMessageReplyMarkup: vi.fn(async (..._args: unknown[]) => true),
    createForumTopic: vi.fn(async (_chat: number, name: string) => ({ message_thread_id: nextTopic++, name, icon_color: 0 })),
    editForumTopic: vi.fn(async (..._args: unknown[]) => true as const),
    deleteForumTopic: vi.fn(async (..._args: unknown[]) => true as const),
    /** 살아 있는지 묻는 호출(T-943)은 raw 로 간다. 기본은 모든 토픽이 살아 있다(2026-11-08 실측 응답). */
    raw: {
      sendMessage: vi.fn(async (..._args: unknown[]): Promise<{ message_id: number }> => {
        throw apiError(400, "Bad Request: message to be replied not found");
      }),
      deleteMessage: vi.fn(async (..._args: unknown[]) => true as const),
    },
  };
  const store: OwnerCommandProjects = {
    listProjectNames: () => ({ ok: true as const, value: [...projectNames].sort() }),
    resolveBinding: (key) => {
      const name = bindings[key];
      return name !== undefined && projectNames.includes(name) ? name : undefined;
    },
    setBinding: (key, name) => {
      if (!projectNames.includes(name)) return false;
      bindings[key] = name;
      return true;
    },
    createProject: (params) => {
      if (projectNames.includes(params.name)) return { ok: false, reason: `project already exists: ${params.name}` } as never;
      projectNames.push(params.name);
      return { ok: true } as never;
    },
    deleteProject: () => ({ ok: false, reason: "not in this harness" }) as never,
    readProjectFile: () => undefined,
  };
  const service = new OwnerCommandService({
    locale: "ko",
    projects: store,
    removeProject: storeRemoval(store),
    projectKickoff: (name) => `KICKOFF ${name}`,
    ...(options.skills ? { skills: options.skills } : {}),
  });
  const logger = new InMemoryStructuredLogger();
  const clear = vi.fn((key: string) => {
    delete bindings[key];
  });
  const bind = vi.fn((key: string, name: string) => store.setBinding(key, name));
  const topics = new TelegramProjectTopics({ held: new TelegramHeldTurns(),
    api: api as never,
    logger,
    bindings: { resolve: (key) => store.resolveBinding(key), list: () => ({ ...bindings }), clear, bind },
  });
  const startRun = vi.fn();
  const commands = new TelegramOwnerCommands({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    startRun,
    logger,
    text: telegramText("ko"),
    locale: "ko",
    service,
    resolveProject: (key) => store.resolveBinding(key),
    inlineButtons: options.inlineButtons ?? "on",
    topics,
    deliverMissed: deliveryFromFakes({ takeMissed: options.takeMissed }),
    recordMissedShown: options.recordMissedShown,
    extractProjectName: options.extractProjectName,
    nowMs: options.nowMs,
  });
  /** (text, thread) of every sendMessage, in order. */
  const sent = () =>
    api.sendMessage.mock.calls.map(([, text, opts]) => ({
      text: String(text),
      thread: (opts as { message_thread_id?: number } | undefined)?.message_thread_id,
    }));
  /** Callback data of the buttons in the n-th sendMessage that carried a keyboard. */
  const buttonsOf = (call: unknown[]) => {
    const markup = (call[2] as { reply_markup?: { inline_keyboard: { callback_data?: string }[][] } } | undefined)?.reply_markup;
    return (markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
  };
  const ctx = (topicId: number | undefined, extra: { isDirect?: boolean; ownerVerified?: boolean } = {}) => ({
    chatId: TOPIC_CHAT,
    sessionKey: "s",
    caller: OWNER,
    isDirect: extra.isDirect ?? true,
    topicId,
    ownerVerified: extra.ownerVerified ?? true,
  });
  /** 이 토픽들은 지워진 것으로 답한다 — 살아 있는지 묻는 호출(T-943)이 `message thread not found` 를 받는다. */
  const deleteTopics = (...topicIds: number[]) => {
    api.raw.sendMessage.mockImplementation(async (...args: unknown[]) => {
      const payload = args[0] as { message_thread_id?: number };
      if (payload.message_thread_id !== undefined && topicIds.includes(payload.message_thread_id)) throw threadNotFound();
      throw apiError(400, "Bad Request: message to be replied not found");
    });
  };
  /** 그 토픽에 마지막으로 보낸 피커의 "새 프로젝트" 버튼 데이터(`prj:new:<token>`). 없으면 undefined. */
  const newData = (topicId?: number): string | undefined => {
    for (const call of [...api.sendMessage.mock.calls].reverse()) {
      if (topicId !== undefined && (call[2] as { message_thread_id?: number } | undefined)?.message_thread_id !== topicId) continue;
      const markup = (call[2] as { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined)?.reply_markup;
      const hit = (markup?.inline_keyboard ?? []).flat().find((b) => b.callback_data?.startsWith("prj:new:"));
      if (hit) return hit.callback_data;
    }
    return undefined;
  };
  const pressNew = (topicId: number | undefined, extra: { ownerVerified?: boolean; data?: string } = {}) => {
    const answer = vi.fn(async (_text: string | undefined) => true);
    const data = extra.data ?? newData(topicId);
    return commands
      .pressTopicNew({
        token: data?.slice("prj:new:".length),
        chatId: TOPIC_CHAT,
        messageId: 55,
        ownerVerified: extra.ownerVerified ?? true,
        isDirect: true,
        answer,
      })
      .then(() => answer);
  };
  /** 먼저 보낸 피커 키보드에서 이 프로젝트 라벨의 버튼 데이터(`prj:use:<token>`)를 꺼낸다. 없으면 undefined. */
  const useData = (name: string, topicId?: number): string | undefined => {
    for (const call of [...api.sendMessage.mock.calls].reverse()) {
      if (topicId !== undefined && (call[2] as { message_thread_id?: number } | undefined)?.message_thread_id !== topicId) continue;
      const markup = (call[2] as { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined)?.reply_markup;
      const hit = (markup?.inline_keyboard ?? []).flat().find((b) => (b.text === name || b.text === `→ ${name}`) && b.callback_data?.startsWith("prj:use:"));
      if (hit) return hit.callback_data;
    }
    return undefined;
  };
  const press = (name: string, topicId: number | undefined, data: string | undefined = useData(name, topicId)) =>
    commands.pickProject({
      token: data?.slice("prj:use:".length),
      chatId: TOPIC_CHAT,
      pickerMessageId: 55,
      ownerVerified: true,
      isDirect: true,
      answer: vi.fn(async () => true),
    });
  const unbound = (topicId: number, message: string, incomingMessageId = 4242) =>
    commands.openUnboundTopic({ chatId: TOPIC_CHAT, topicId, caller: OWNER, isDirect: true, ownerVerified: true, message, incomingMessageId, forwarded: false });
  /** 빈 토픽의 "만들까요?" 버튼 누름(T-817). `data` 는 버튼의 callback_data(`prj:ny:<t>`·`prj:nn:<t>`). */
  const pressCreate = (data: string | undefined, topicId: number | undefined, extra: { ownerVerified?: boolean } = {}) => {
    const match = /^prj:(ny|nn):(.+)$/.exec(data ?? "");
    const answer = vi.fn(async (_text: string | undefined) => true);
    const done = commands.pressTopicCreate({
      action: match?.[1],
      token: match?.[2],
      chatId: TOPIC_CHAT,
      messageId: 66,
      ownerVerified: extra.ownerVerified ?? true,
      isDirect: true,
      answer,
    });
    return done.then(() => answer);
  };
  /**
   * 피커 키보드의 모양: `prj:use:<16hex 토큰>` 버튼은 라벨(현재 표시 `→ ` 제외)로, 그 밖의 버튼은 데이터 그대로.
   * 토큰형이 아닌 `prj:use:` 데이터가 있으면 던진다.
   */
  const pickShape = (call: unknown[]): string[] => {
    const markup = (call[2] as { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined)?.reply_markup;
    return (markup?.inline_keyboard ?? []).flat().map((b) => {
      const data = b.callback_data ?? "";
      if (data.startsWith("prj:new:")) {
        if (!/^prj:new:[0-9a-f]{16}$/.test(data)) throw new Error(`not a token button: ${data}`);
        return "prj:new";
      }
      if (!data.startsWith("prj:use:")) return data;
      if (!/^prj:use:[0-9a-f]{16}$/.test(data)) throw new Error(`not a token button: ${data}`);
      return b.text.replace(/^→ /, "");
    });
  };
  /** 키보드가 달린 마지막 sendMessage 의 피커 모양(`pickShape`). */
  const lastPick = () => {
    const call = [...api.sendMessage.mock.calls].reverse().find((c) => (c[2] as { reply_markup?: unknown } | undefined)?.reply_markup);
    return call ? pickShape(call) : [];
  };
  /** 키보드가 달린 마지막 sendMessage 의 버튼 데이터. */
  const lastButtons = () => {
    const call = [...api.sendMessage.mock.calls].reverse().find((c) => (c[2] as { reply_markup?: unknown } | undefined)?.reply_markup);
    return call ? buttonsOf(call) : [];
  };
  return {
    api, bindings, projectNames, service, logger, clear, bind, topics, startRun, commands, sent, buttonsOf, ctx, press, unbound,
    pressCreate, lastButtons, deleteTopics, pressNew, newData, useData, pickShape, lastPick,
  };
}
