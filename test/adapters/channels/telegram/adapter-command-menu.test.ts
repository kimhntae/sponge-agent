/**
 * 기동 때 Telegram `/` 명령 메뉴(`setMyCommands`)를 명령 뜻 원본(`telegram.json` `commands`)으로 등록한다 (T-1448).
 * 등록 실패·지연은 기동과 폴링을 막지 않고 경고 로그만 남긴다.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { TELEGRAM_OWNER_COMMANDS } from "../../../../src/adapters/channels/telegram/commands.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { adapterState, makeAdapter } from "../../../helpers/telegram-adapter-harness.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

type MenuApi = typeof mockApi & { setMyCommands?: ReturnType<typeof vi.fn> };
const api = mockApi as MenuApi;

describe("Telegram 명령 메뉴 등록 (T-1448)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    adapterState.locale = "ko";
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    api.setMyCommands = vi.fn().mockResolvedValue(true);
  });

  it("T-1448 기동하면 소유자 명령 전부를 기본 scope 로 한 번 등록한다", async () => {
    const { adapter } = makeAdapter();
    await adapter.start();
    expect(api.setMyCommands).toHaveBeenCalledTimes(1);
    const args = api.setMyCommands!.mock.calls[0]!;
    expect(args).toHaveLength(1);
    expect((args[0] as { command: string }[]).map((entry) => entry.command)).toEqual([...TELEGRAM_OWNER_COMMANDS]);
  });

  it.each(["ko", "en"] as const)("T-1448 뜻은 표시 언어(%s)의 원본 그대로다", async (locale) => {
    adapterState.locale = locale;
    const { adapter } = makeAdapter();
    await adapter.start();
    const sent = api.setMyCommands!.mock.calls[0]![0] as { command: string; description: string }[];
    const source = telegramText(locale).commands;
    for (const entry of sent) expect(entry.description).toBe(source[entry.command as keyof typeof source]);
  });

  it("T-1448 등록이 끝나지 않아도 start() 는 기다리지 않고 폴링에 들어간다", async () => {
    api.setMyCommands = vi.fn().mockReturnValue(new Promise(() => {}));
    const { adapter } = makeAdapter();
    await adapter.start();
    expect(mockBot.start).toHaveBeenCalled();
  });

  it("T-1448 등록이 reject 되면 경고 로그 1건만 남기고 기동은 계속된다", async () => {
    api.setMyCommands = vi.fn().mockRejectedValue(new Error("telegram down"));
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ logger });
    await adapter.start();
    await vi.waitFor(() => {
      expect(logger.snapshot().filter((entry) => entry.event === "telegram.command_menu.failed")).toHaveLength(1);
    });
    expect(mockBot.start).toHaveBeenCalled();
  });

  it("T-1448 목 api 에 setMyCommands 가 없어도(동기 throw) 기동이 깨지지 않는다", async () => {
    delete api.setMyCommands;
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ logger });
    await expect(adapter.start()).resolves.toBeUndefined();
    expect(mockBot.start).toHaveBeenCalled();
  });
});
