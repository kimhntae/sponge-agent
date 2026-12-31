import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_OWNER_COMMANDS } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locale } from "../../../../src/contracts/config/locale.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { formatGrantList, type GrantAdmin } from "../../../../src/contracts/security/path-grants.js";
import type { SessionBypassAdmin } from "../../../../src/contracts/security/session-bypass.js";
import {
  TelegramChannelAdapter,
  type TelegramAdapterOptions,
} from "../../../../src/adapters/channels/telegram/adapter.js";
import { classifyBashConfirmAnswer, formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { AutoReplyPipeline } from "../../../../src/app/auto-reply/pipeline.js";
import { bindInboundScreen } from "../../../../src/app/auto-reply/inbound-scan.js";
import { saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { withOwnerCommands, type LegacyOwnerCommandStores } from "../../../helpers/telegram-owner-commands.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

/**
 * 언어 설정이 Telegram 문구에 닿는지 본다. 한국어 화면의 글자는 `adapter*.test.ts` 가 지키고,
 * 여기서는 영어 설정에서 이 채널이 직접 만드는 문구에 한글이 남지 않는지와, 언어가 바뀌어도
 * 달라지면 안 되는 것(버튼의 callback 데이터, 텍스트 승인 답 인식)을 본다.
 */

const HANGUL = /[가-힣]/;

type Handler = (ctx: Record<string, unknown>) => Promise<void>;
type Button = { label: string; data: string };

let messageHandler: Handler | null = null;
/** 만들어진 키보드마다의 버튼 목록 — 만든 순서대로. */
let keyboards: Button[][] = [];

const mockApi = {
  config: { use: vi.fn() },
  sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
  editMessageText: vi.fn().mockResolvedValue({}),
  editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
  sendChatAction: vi.fn().mockResolvedValue({}),
  deleteMessage: vi.fn().mockResolvedValue(true),
  setMessageReaction: vi.fn().mockResolvedValue(true),
};

const mockBot = {
  callbackQuery: vi.fn(),
  on: vi.fn(),
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  catch: vi.fn(),
  api: mockApi,
};

vi.mock("grammy", () => ({
  Bot: vi.fn().mockImplementation(function () { return mockBot; }),
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const buttons: Button[] = [];
    keyboards.push(buttons);
    const kb = {
      text: (label: string, data: string) => {
        buttons.push({ label, data });
        return kb;
      },
      row: () => kb,
    };
    return kb;
  }),
}));

const OWNER = 5100;
const GROUP = -5200;
const BLOCKED_GROUP = -5300;

function makeAdapter(locale: Locale, extra: Partial<TelegramAdapterOptions> & LegacyOwnerCommandStores = {}) {
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
  const pipeline = new AutoReplyPipeline(runtime);
  const submitSpy = vi.spyOn(pipeline, "submit");
  const adapter = new TelegramChannelAdapter({
    cliCommands: CLI_OWNER_COMMANDS,
    token: "bot-test-token",
    screenInbound: bindInboundScreen(undefined),
    locale,
    runtime,
    pipeline,
    executor: { execute: vi.fn().mockResolvedValue({ assistantText: "ok", toolCalls: [] }) } as never,
    ownerId: OWNER,
    allowedChatIds: [GROUP],
    logger,
    ...withOwnerCommands(locale, extra),
  });
  return { adapter, runtime, submitSpy };
}

async function say(chatId: number, text: string, opts: { fromId?: number; chatType?: string } = {}) {
  await messageHandler!({
    chat: { id: chatId, type: opts.chatType ?? "private" },
    from: { id: opts.fromId ?? OWNER },
    message: { message_id: 4242, text },
  });
}

const dm = (text: string) => say(OWNER, text);
const sent = (chatId: number): string[] =>
  mockApi.sendMessage.mock.calls.filter(([to]) => to === chatId).map(([, text]) => String(text));
const lastSent = (chatId: number): string => sent(chatId).at(-1) ?? "";
const callback = (prefix: "pa:" | "prj:use:") =>
  mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes(prefix))?.[1] as Handler;

const approvalRequest: ApprovalRequest = {
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [
    { path: "/some/outside/path", mode: "write" },
    { path: "/some/outside/other", mode: "read" },
  ],
  command: "echo hi > /some/outside/path",
  scopes: ["once", "session", "persistent"],
};

beforeEach(() => {
  messageHandler = null;
  keyboards = [];
  vi.clearAllMocks();
  mockApi.sendMessage.mockReset();
  mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
  mockBot.on.mockImplementation((event: string, handler: Handler) => {
    if (event === "message:text") messageHandler = handler;
  });
});

describe("Telegram 어댑터 — 영어 설정에서 직접 만드는 문구", () => {
  it("T4 차단된 채팅의 안내가 영어이고 chat ID 를 담는다", async () => {
    const { adapter, submitSpy } = makeAdapter("en");
    await adapter.start();
    await say(BLOCKED_GROUP, "hello", { chatType: "group" });

    expect(submitSpy).not.toHaveBeenCalled();
    expect(sent(BLOCKED_GROUP)).toEqual([telegramText("en").blockedChatNotice(BLOCKED_GROUP)]);
    expect(lastSent(BLOCKED_GROUP)).toContain(String(BLOCKED_GROUP));
    expect(HANGUL.test(lastSent(BLOCKED_GROUP))).toBe(false);
  });

  it("T4 공유 세션 안내가 영어다", async () => {
    const { adapter } = makeAdapter("en");
    await adapter.start();
    await say(GROUP, "hello", { chatType: "group" });

    expect(sent(GROUP)).toContain(telegramText("en").sharedSessionNotice);
    expect(sent(GROUP).some((text) => HANGUL.test(text))).toBe(false);
  });

  it("T4 차단된 채팅에서 누른 버튼의 답이 영어다", async () => {
    const { adapter } = makeAdapter("en");
    await adapter.start();
    for (const prefix of ["pa:", "prj:use:"] as const) {
      const answerCallbackQuery = vi.fn();
      await callback(prefix)({
        match: ["", "x", "once"],
        chat: { id: BLOCKED_GROUP, type: "group" },
        from: { id: OWNER },
        answerCallbackQuery,
      });
      expect(answerCallbackQuery).toHaveBeenCalledWith({ text: telegramText("en").blockedCallback });
    }
  });

  it("T4 /stop 응답이 영어다", async () => {
    const { adapter } = makeAdapter("en");
    await adapter.start();
    await dm("/stop");
    expect(lastSent(OWNER)).toBe(telegramText("en").stop.nothingRunning);

    await say(GROUP, "/stop", { fromId: 999, chatType: "group" });
    expect(sent(GROUP)).toContain(telegramText("en").stop.ownerOnly);
    expect(sent(GROUP).some((text) => HANGUL.test(text))).toBe(false);
  });

  it("T4 /grants 의 안내·사용법·해제 결과가 영어다", async () => {
    // 문구는 core/commands/owner-command-text.ts 로 옮겨 갔다 (명령 통합 D4).
    const text = { ...ownerCommandText("en").grants, unavailable: ownerCommandText("en").unavailable.grants };
    const bare = makeAdapter("en");
    await bare.adapter.start();
    await dm("/grants");
    expect(lastSent(OWNER)).toBe(text.unavailable);

    const grants: GrantAdmin = {
      list: () => [],
      revoke: (_key, n) =>
        n === 1
          ? { ok: true, revoked: { n: 1, scope: "persistent", mode: "write", path: "/outside/a", applied: true } as never }
          : { ok: false, reason: n === 2 ? "not_found" : "save_failed" } as never,
      clearSession: () => undefined,
    };
    const { adapter } = makeAdapter("en", { grants });
    await adapter.start();
    await say(GROUP, "/grants", { chatType: "group" });
    expect(lastSent(GROUP)).toBe(text.ownerDmOnly);
    await dm("/grants what");
    expect(lastSent(OWNER)).toBe(text.usage);
    await dm("/grants revoke 1");
    expect(lastSent(OWNER)).toBe(text.revoked("persistent", "/outside/a"));
    await dm("/grants revoke 2");
    expect(lastSent(OWNER)).toBe(text.notFound(2));
    await dm("/grants revoke 3");
    expect(lastSent(OWNER)).toBe(text.saveFailed);
    expect(sent(OWNER).some((line) => HANGUL.test(line))).toBe(false);
  });

  it.each(["en", "ko"] as const)("T-51 /grants 목록 표가 언어 설정(%s)을 따른다", async (locale) => {
    const listed = [
      { n: 1, scope: "persistent", mode: "write", path: "/outside/a", applied: true },
      { n: 2, scope: "session", mode: "read", path: "/outside/b", applied: true },
    ] as const;
    const grants: GrantAdmin = { list: () => [...listed], revoke: () => ({ ok: false, reason: "not_found" }), clearSession: () => undefined };
    const { adapter } = makeAdapter(locale, { grants });
    await adapter.start();
    await dm("/grants");
    expect(lastSent(OWNER)).toBe(formatGrantList(listed, locale));
    expect(HANGUL.test(lastSent(OWNER))).toBe(locale === "ko");
    if (locale === "ko") {
      expect(lastSent(OWNER)).toBe("승인 목록 (해제: /grants revoke <번호>)\n1. [영구·쓰기] /outside/a\n2. [세션·읽기] /outside/b");
    }
  });

  it.each(["en", "ko"] as const)("T-51 파손된 설정에 모델을 저장하지 못하면 그 언어(%s)로 이유를 말한다", async (locale) => {
    const dir = await mkdtemp(join(tmpdir(), "telegram-locale-corrupt-"));
    const configPath = join(dir, "sponge.config.json");
    const profiles = [{ profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false }];
    const profilesAccessor: ProfilesAccessor = {
      // The accessor decides the mismatch and its substitute (T-346).
      getProfiles: vi.fn().mockResolvedValue({
        profiles,
        defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" },
      }),
      getCachedProfiles: vi.fn().mockReturnValue(undefined),
      getContextWindow: vi.fn().mockReturnValue(undefined),
      pickerProfiles: (profiles) => [...profiles],
      refreshForPicker: vi.fn().mockResolvedValue(undefined),
      refreshIfStale: vi.fn().mockResolvedValue(undefined),
    };
    try {
      await saveDefaultModel(configPath, "anthropic/gone");
      const { adapter } = makeAdapter(locale, { profilesAccessor, configPath });
      await adapter.start();

      const pending = dm("hello");
      await vi.waitFor(() => expect(lastSent(OWNER)).toContain("anthropic/gone"));
      // 고르는 사이에 설정 파일이 깨졌다 — 저장이 거부된다.
      await writeFile(configPath, '{"defaultModel": sk-TESTSECRET-9f3');
      await dm("1");
      await pending;

      const notice = lastSent(OWNER);
      expect(notice.startsWith("⚠️ ")).toBe(true);
      expect(notice).toContain(configPath);
      expect(notice).not.toContain("TESTSECRET");
      expect(HANGUL.test(notice.replaceAll(dir, ""))).toBe(locale === "ko");
      if (locale === "ko") expect(notice).toContain("설정 파일이 파손되어 저장을 거부했습니다");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("T4 /bypass 의 안내·사용법·켜짐·꺼짐이 영어다", async () => {
    const text = { ...ownerCommandText("en").bypass, unavailable: ownerCommandText("en").unavailable.bypass };
    const bare = makeAdapter("en");
    await bare.adapter.start();
    await dm("/bypass");
    expect(lastSent(OWNER)).toBe(text.unavailable);

    let on = false;
    const bypass: SessionBypassAdmin = {
      isOn: () => on,
      set: (_key, value) => {
        on = value;
      },
      clearSession: () => undefined,
    };
    const { adapter } = makeAdapter("en", { bypass });
    await adapter.start();
    await say(GROUP, "/bypass on", { chatType: "group" });
    expect(lastSent(GROUP)).toBe(text.ownerDmOnly);
    await dm("/bypass maybe");
    expect(lastSent(OWNER)).toBe(text.usage);
    await dm("/bypass on");
    expect(lastSent(OWNER)).toBe(text.turnedOn);
    expect(on).toBe(true);
    await dm("/bypass off");
    expect(lastSent(OWNER)).toBe(text.turnedOff);
    expect(sent(OWNER).some((line) => HANGUL.test(line))).toBe(false);
  });

  it("T4 /project 의 목록·전환·안내가 영어다", async () => {
    const text = telegramText("en").project;
    const shared = ownerCommandText("en").project;
    const projects = {
      list: vi.fn(() => ["acme", "diary"]),
      resolve: () => "acme",
      use: (_key: string, name: string) => name === "acme",
      create: () => ({ ok: true as const }),
    };
    const { adapter } = makeAdapter("en", { projects });
    await adapter.start();

    await dm("/project use acme");
    expect(lastSent(OWNER)).toBe(shared.switched("acme", "acme"));
    await dm("/project use nope");
    expect(lastSent(OWNER)).toBe(shared.failed(shared.reasons.notFound("nope"), shared.createHint("nope")));
    expect(lastSent(OWNER)).not.toMatch(/[가-힣]/);
    await dm("/project");
    expect(lastSent(OWNER)).toBe(text.pick);
    // 그룹에서는 소유자도 거부된다 — /project 는 소유자 1:1 전용 (명령 통합 §1).
    await say(GROUP, "/project", { chatType: "group" });
    expect(lastSent(GROUP)).toBe(shared.ownerDmOnly);
    await say(GROUP, "/project", { fromId: 999, chatType: "group" });
    expect(lastSent(GROUP)).toBe(shared.ownerDmOnly);

    projects.list.mockReturnValue([]);
    await dm("/project");
    expect(lastSent(OWNER)).toBe(shared.none);

    const off = makeAdapter("en", { projects: { ...projects, list: () => ["acme"] }, inlineButtons: "off" });
    await off.adapter.start();
    await dm("/project");
    expect(lastSent(OWNER)).toBe(text.pickerOff);

    expect([...sent(OWNER), ...sent(GROUP)].filter((line) => HANGUL.test(line))).toEqual([]);
  });

  it("T4 /project 버튼의 답과 전환 안내가 영어다", async () => {
    const text = telegramText("en").project;
    const use = vi.fn((_key: string, name: string) => name === "acme");
    const { adapter } = makeAdapter("en", {
      projects: { list: () => ["acme", "nope"], resolve: () => undefined, use, create: () => ({ ok: true as const }) },
    });
    await adapter.start();
    // 피커를 먼저 띄우고, 그 키보드의 버튼 데이터(토큰형)로 누른다. 실패한 전환은 버튼을 남기므로 실패를 먼저 누른다.
    await dm("/project");
    const press = async (name: string, fromId = OWNER) => {
      const data = keyboards.flat().reverse().find((b) => b.label === name && b.data.startsWith("prj:use:"))!.data;
      const answerCallbackQuery = vi.fn();
      await callback("prj:use:")({
        match: [data, data.slice("prj:use:".length)],
        chat: { id: OWNER, type: "private" },
        from: { id: fromId },
        answerCallbackQuery,
      });
      return answerCallbackQuery.mock.calls[0]?.[0] as { text: string };
    };

    expect(await press("nope")).toEqual({ text: text.switchFailedPopup });
    expect(await press("acme")).toEqual({ text: text.switchedPopup("acme") });
    expect(lastSent(OWNER)).toBe(text.switchedIndependent("acme"));
  });

  it("T4 /project new 는 묻지 않고 만들며, 생성 알림과 실패 문구가 영어다 (T-162)", async () => {
    const shared = ownerCommandText("en").project;
    const create = vi.fn<(key: string, name: string, seed: object) => { ok: true } | { ok: false; reason: string }>(
      () => ({ ok: true }),
    );
    const { adapter } = makeAdapter("en", {
      projects: { list: () => [], resolve: () => undefined, use: () => true, create },
    });
    await adapter.start();

    await dm("/project new acme");
    expect(lastSent(OWNER)).toBe(shared.created("acme", undefined));
    expect(sent(OWNER)).toHaveLength(1);
    expect(HANGUL.test(lastSent(OWNER))).toBe(false);

    create.mockReturnValue({ ok: false, reason: "REASON" });
    await dm("/project new acme");
    expect(lastSent(OWNER)).toBe(shared.failed("REASON", ""));
  });

  it("T4 모델 재선택 안내가 영어다", async () => {
    const text = telegramText("en").model;
    const dir = await mkdtemp(join(tmpdir(), "telegram-locale-test-"));
    const configPath = join(dir, "sponge.config.json");
    const profiles = [{ profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false }];
    const profilesAccessor: ProfilesAccessor = {
      // The accessor decides the mismatch and its substitute (T-346).
      getProfiles: vi.fn().mockResolvedValue({
        profiles,
        defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" },
      }),
      getCachedProfiles: vi.fn().mockReturnValue(undefined),
      getContextWindow: vi.fn().mockReturnValue(undefined),
      pickerProfiles: (profiles) => [...profiles],
      refreshForPicker: vi.fn().mockResolvedValue(undefined),
      refreshIfStale: vi.fn().mockResolvedValue(undefined),
    };
    try {
      await saveDefaultModel(configPath, "anthropic/gone");
      const { adapter } = makeAdapter("en", { profilesAccessor, configPath });
      await adapter.start();

      const unrecognized = dm("hello");
      await vi.waitFor(() =>
        expect(lastSent(OWNER)).toBe(text.reselect("anthropic/gone", "1. anthropic/claude-a")),
      );
      // A number outside the list closes the question (T-161: any other text would go on as a message).
      await dm("9");
      await unrecognized;
      expect(lastSent(OWNER)).toBe(text.notRecognized);

      const chosen = dm("hello");
      await vi.waitFor(() => expect(lastSent(OWNER)).toContain("anthropic/gone"));
      await dm("1");
      await chosen;
      expect(sent(OWNER)).toContain(text.saved("anthropic/claude-a"));
      expect(sent(OWNER).filter((line) => HANGUL.test(line))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("T4 실패·시간 초과 알림이 영어다", async () => {
    const text = telegramText("en").run;
    const { adapter, runtime, submitSpy } = makeAdapter("en");
    const onEvent = vi.spyOn(runtime, "onEvent");
    await adapter.start();
    const listener = onEvent.mock.calls.at(-1)![0];

    const arm = async (runId: string) => {
      await dm("go");
      const args = submitSpy.mock.calls.at(-1)![0] as unknown as { onAccepted: (runId: string) => void };
      args.onAccepted(runId);
      mockApi.sendMessage.mockClear();
    };
    const event = (runId: string, stream: string, data?: unknown) =>
      ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;

    await arm("run-failed");
    listener(event("run-failed", "run.failed", { message: "boom" }));
    await vi.waitFor(() => expect(lastSent(OWNER)).toBe(`${text.failed}\n(boom)\n${text.retry}`));

    await arm("run-timeout");
    listener(event("run-timeout", "run.aborted", { reason: "timeout" }));
    await vi.waitFor(() => expect(lastSent(OWNER)).toBe(`${text.timedOut}\n(timeout)\n${text.retry}`));
    expect(HANGUL.test(lastSent(OWNER))).toBe(false);
  });
});

describe("Telegram 어댑터 — 승인 창", () => {
  async function openApproval(locale: Locale) {
    const { adapter } = makeAdapter(locale);
    await adapter.start();
    keyboards = [];
    const pending = askApproval(adapter, OWNER, approvalRequest);
    await vi.waitFor(() => expect(mockApi.sendMessage).toHaveBeenCalled());
    const [, body] = mockApi.sendMessage.mock.calls.at(-1)!;
    return { adapter, pending, body: String(body), buttons: keyboards.at(-1)! };
  }

  it("T5 버튼의 callback 데이터·개수·순서는 언어와 무관하고 라벨만 다르다", async () => {
    const ko = await openApproval("ko");
    await dm("no");
    await ko.pending;
    mockApi.sendMessage.mockClear();
    const en = await openApproval("en");
    await dm("no");
    await en.pending;

    // 요청 ID 는 창마다 새로 뽑으므로 그 자리만 가리고 비교한다.
    const shape = (buttons: Button[]) => buttons.map((b) => b.data.replace(/^pa:[^:]+:/, "pa:<id>:"));
    expect(shape(en.buttons)).toEqual(["pa:<id>:once", "pa:<id>:session", "pa:<id>:persistent", "pa:<id>:deny"]);
    expect(shape(en.buttons)).toEqual(shape(ko.buttons));

    expect(ko.buttons.map((b) => b.label)).toEqual(["한 번", "이 세션", "영구", "거부"]);
    expect(en.buttons.map((b) => b.label)).toEqual(["Once", "This session", "Always", "Deny"]);
  });

  it("T10 PM-05 영어 승인 창에도 도구·접근 종류·경로가 모두 있다", async () => {
    const { body, pending } = await openApproval("en");
    await dm("no");
    await pending;

    expect(body).toBe(formatApprovalMessage(approvalRequest, telegramText("en").approval));
    expect(body).toContain("bash");
    expect(body).toContain("• [write] /some/outside/path");
    expect(body).toContain("• [read] /some/outside/other");
    expect(body).toContain("echo hi > /some/outside/path");
    expect(HANGUL.test(body)).toBe(false);
  });

  it("T4 승인 버튼의 답(소유자 아님·만료·선택 결과)이 영어다", async () => {
    const text = telegramText("en").approval;
    const { pending, buttons } = await openApproval("en");
    const requestId = buttons[0]!.data.split(":")[1]!;
    const press = async (id: string, answer: string, fromId: number, chat = { id: OWNER, type: "private" }) => {
      const answerCallbackQuery = vi.fn();
      await callback("pa:")({
        match: ["", id, answer],
        chat,
        from: { id: fromId },
        answerCallbackQuery,
      });
      return answerCallbackQuery.mock.calls[0]?.[0] as { text: string };
    };

    // 허용된 그룹의 다른 사람 — 입장은 통과하지만 소유자가 아니다.
    expect(await press(requestId, "once", 999, { id: GROUP, type: "group" })).toEqual({ text: text.ownerOnly });
    expect(await press("no-such-request", "once", OWNER)).toEqual({ text: text.expired });
    expect(await press(requestId, "session", OWNER)).toEqual({ text: "This session" });
    expect(await pending).toBe("session");
  });
});

describe("텍스트 승인 답 — 언어 설정과 무관하게 같은 낱말을 받는다", () => {
  const YES = ["yes", "승인", "응", "네"];
  const NO = ["no", "거부", "아니오", "아니요"];

  it("T6 낱말 판정은 언어를 받지 않는다", () => {
    for (const word of YES) expect(classifyBashConfirmAnswer(word)).toBe("approve");
    for (const word of NO) expect(classifyBashConfirmAnswer(word)).toBe("deny");
    expect(classifyBashConfirmAnswer("maybe")).toBeNull();
  });

  it.each(["ko", "en"] as const)("T6 %s 설정의 어댑터가 한글·영어 답을 모두 승인·거부로 받는다", async (locale) => {
    const { adapter, submitSpy } = makeAdapter(locale);
    await adapter.start();
    for (const [words, expected] of [
      [YES, "once"],
      [NO, "deny"],
    ] as const) {
      for (const word of words) {
        const pending = askApproval(adapter, OWNER, approvalRequest);
        await Promise.resolve();
        await Promise.resolve();
        await dm(word);
        expect(await pending, `${locale} ${word}`).toBe(expected);
      }
    }
    expect(submitSpy).not.toHaveBeenCalled();
  });
});
