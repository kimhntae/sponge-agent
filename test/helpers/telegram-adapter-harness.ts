/**
 * `TelegramChannelAdapter` 테스트 조립 — 어댑터 생성·수신 메시지 흉내·낡은 기본 모델 설정.
 *
 * `grammy` 는 쓰는 테스트 파일이 `telegram-grammy-mock.ts` 로 목을 건 상태여야 한다(그 파일 머리 참고).
 */
import { CLI_OWNER_COMMANDS } from "../../src/adapters/channels/cli/builtin-commands.js";
import { vi } from "vitest";
import { deliveryFromFakes } from "./missed-delivery-fakes.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserLoginPort } from "../../src/contracts/browser/login-port.js";
import type { StructureReviewAdmin } from "../../src/contracts/projects/structure-review.js";
import type { GrantAdmin } from "../../src/contracts/security/path-grants.js";
import type { SessionBypassAdmin } from "../../src/contracts/security/session-bypass.js";
import type { ProjectRemoval } from "../../src/contracts/commands/owner-commands.js";
import type { BuiltinSkillAdmin } from "../../src/contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin } from "../../src/contracts/skills/draft-admin.js";
import type { ProfilesAccessor } from "../../src/contracts/models/profiles-accessor.js";
import { TelegramChannelAdapter, type RoutedProject } from "../../src/adapters/channels/telegram/adapter.js";
import type { PollingTimers } from "../../src/adapters/channels/telegram/polling-supervisor.js";
import { SpongeAgentRuntime } from "../../src/app/agent/runtime.js";
import { AutoReplyPipeline } from "../../src/app/auto-reply/pipeline.js";
import { bindInboundScreen } from "../../src/app/auto-reply/inbound-scan.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { saveDefaultModel } from "../../src/platform/config/model-config.js";
import { withOwnerCommands } from "./telegram-owner-commands.js";
import type { MissedNotifications } from "../../src/contracts/gateway/missed-notifications.js";
import type { ProjectNameExtractor } from "../../src/contracts/projects/project-name.js";
import { botState } from "./telegram-grammy-mock.js";
import { InMemorySessionStore } from "./in-memory-session-store.js";

const testLogger = new InMemoryStructuredLogger();

/**
 * 입장 관문(`chat-admission`) 이전에 쓰인 테스트들이 쓰는 chat ID.
 *
 * 그 테스트들은 "owner 1:1 DM이 아닌 채팅도 응답받는다"를 전제로 다른 동작(스캔·고지·토픽·미리보기)을
 * 검증한다. 관문이 생긴 뒤에는 그 전제가 "허용 목록에 있는 채팅"이므로 `makeAdapter`가 기본으로 넣어 준다.
 * **새 테스트가 여기 없는 ID로 비-DM 메시지를 보내면 차단된다** — 그게 실제 기본 동작이다.
 * 관문 자체를 보는 테스트는 `allowedChatIds`를 직접 넘긴다.
 */
const PRE_GATE_FIXTURE_CHAT_IDS: readonly number[] = [
  1, 2, 3, 4, 5, 6, 7, 42, 99, 100, 111, 200, 222, 555, 556, 557, 559, 560, 562, 1234, 5001, 12345,
  6600, 7701, 8100, 9001, 9002, 9301, -8200, -8201, -9201, -9202, -1001234,
];

/** 어댑터를 만들 언어 — 기본은 한국어다. 영어 화면을 보는 테스트만 바꾸고 끝에 되돌린다. */
export const adapterState: { locale: "ko" | "en" } = { locale: "ko" };

export function makeAdapter(
  extraOptions: {
    allowedChatIds?: readonly number[];
    profilesAccessor?: ProfilesAccessor;
    configPath?: string;
    ownerId?: number;
    injectionScan?: { enabled?: boolean };
    logger?: InMemoryStructuredLogger;
    inlineButtons?: "on" | "off";
    workspaceRootFor?: (sessionKey: string) => string | undefined;
    structure?: StructureReviewAdmin;
    grants?: GrantAdmin;
    bypass?: SessionBypassAdmin;
    browserLogin?: BrowserLoginPort;
    removeProject?: ProjectRemoval;
    skills?: SkillDraftAdmin;
    builtinSkills?: BuiltinSkillAdmin;
    projectKickoff?: (name: string) => string;
    listBindings?: () => Record<string, string>;
    clearBinding?: (channelKey: string) => void;
    setBinding?: (channelKey: string, project: string) => boolean;
    /** 메시지가 갈 프로젝트를 정하고 묶는 정책(T-1400) — 조립은 `resolveChannelProject` 를 넘긴다. */
    routeProject?: (channelKey: string) => RoutedProject;
    /** 묶지 않는 전달이 방에서 쓰는 프로젝트(읽기 전용, T-1856) — 조립은 `resolveOriginConversation` 을 넘긴다. */
    deliveryProject?: (bindingKey: string) => string | undefined;
    /** 빈 토픽의 이름 추출 포트(T-817). */
    extractProjectName?: ProjectNameExtractor;
    /** 프로젝트 보관함 꺼내기·보여 준 기록(T-850). */
    takeMissed?: (projectId: string) => MissedNotifications | undefined;
    putBackMissed?: (projectId: string, missed: MissedNotifications) => boolean;
    recordMissedShown?: (sessionKey: string, missed: MissedNotifications) => void;
    /** 못 보낸 답의 나머지를 보관함에 넣기(T-1518). */
    holdUndelivered?: (sessionKey: string, text: string) => boolean;
    /** 재시작 대기와 수신 복구 뒤 보관함 밀어 보내기의 다음 틱(T-1550). */
    pollingTimers?: PollingTimers;
    /** 수신이 failed 로 굳었을 때(T-1550). */
    onReceiveFailed?: (error: string) => void;
    projects?: {
      list(): string[];
      resolve(channelKey: string): string | undefined;
      use(channelKey: string, name: string): boolean;
      create(
        channelKey: string,
        name: string,
        seed: { tone?: string; purpose?: string },
      ): { ok: true } | { ok: false; reason: string };
    };
  } = {},
) {
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: extraOptions.logger ?? testLogger });
  const pipeline = new AutoReplyPipeline(runtime);
  const submitSpy = vi.spyOn(pipeline, "submit");

  const mockExecutor = {
    execute: vi.fn().mockResolvedValue({ assistantText: "ok", toolCalls: [] }),
  };

  const adapter = new TelegramChannelAdapter({
    cliCommands: CLI_OWNER_COMMANDS,
    token: "bot-test-token",
    locale: adapterState.locale,
    runtime,
    pipeline,
    executor: mockExecutor as never,
    allowedChatIds: PRE_GATE_FIXTURE_CHAT_IDS,
    // 게이트웨이 조립과 같은 묶기 — 스캔 설정과 어댑터 로거(`assembly/telegram.ts`).
    screenInbound: bindInboundScreen(extraOptions.injectionScan, extraOptions.logger),
    ...withOwnerCommands(adapterState.locale, withDelivery(extraOptions)),
  });

  return { adapter, runtime, pipeline, submitSpy, mockExecutor };
}

/** A config whose saved default model is no longer listed, so a session's first message gets the model question. */
export async function staleModelConfig() {
  const dir = await mkdtemp(join(tmpdir(), "telegram-adapter-test-"));
  const configPath = join(dir, "sponge.config.json");
  await saveDefaultModel(configPath, "anthropic/claude-gone");
  const profilesAccessor: ProfilesAccessor = {
    getProfiles: vi.fn().mockResolvedValue({
      profiles: [{ profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false }],
      // The accessor decides the mismatch and its substitute (T-346).
      defaultModelMismatch: { matched: false, savedProfileId: "anthropic/claude-gone", fallbackProfileId: "anthropic/claude-a" },
    }),
    getCachedProfiles: vi.fn().mockReturnValue(undefined),
    getContextWindow: vi.fn().mockReturnValue(undefined),
    pickerProfiles: (profiles) => [...profiles],
    refreshForPicker: vi.fn().mockResolvedValue(undefined),
    refreshIfStale: vi.fn().mockResolvedValue(undefined),
  };
  return { profilesAccessor, configPath, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export async function simulateMessage(
  chatId: number,
  text: string,
  opts: {
    fromId?: number;
    chatType?: string;
    /** 포럼 토픽 id (is_topic_message도 함께 세팅된다). */
    topicId?: number;
    /** 포럼이 아닌 일반 답글 스레드 — message_thread_id만 있고 is_topic_message는 없다. */
    replyThreadId?: number;
  } = {},
) {
  await botState.handler!({
    chat: { id: chatId, ...(opts.chatType ? { type: opts.chatType } : {}) },
    ...(opts.fromId !== undefined ? { from: { id: opts.fromId } } : {}),
    message: {
      message_id: 4242,
      text,
      ...(opts.topicId !== undefined
        ? { is_topic_message: true, message_thread_id: opts.topicId }
        : {}),
      ...(opts.replyThreadId !== undefined ? { message_thread_id: opts.replyThreadId } : {}),
    },
  } as never);
}

/** The inbox fakes a case passes, as the delivery the adapter takes (T-1240). */
function withDelivery<T extends { takeMissed?: unknown; putBackMissed?: unknown }>(
  options: T & Parameters<typeof deliveryFromFakes>[0],
): Omit<T, "takeMissed" | "putBackMissed"> & { deliverMissed?: ReturnType<typeof deliveryFromFakes> } {
  const { takeMissed, putBackMissed, ...rest } = options;
  const deliverMissed = deliveryFromFakes({ takeMissed, putBackMissed });
  return { ...rest, ...(deliverMissed ? { deliverMissed } : {}) };
}
