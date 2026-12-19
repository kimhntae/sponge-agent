/**
 * 실제 Gateway 조립 + 진짜 grammy + 루프백 가짜 Bot API(`fake-telegram-api.ts`) — Telegram 의 흐름을 보는 e2e 가 같이 쓴다
 * (T-1788). 모델은 `scripted-gateway` 의 대본 대역이다.
 *
 * - **정리 순서**: 가짜 서버의 `close` 를 Gateway 보다 **먼저** 정리 목록에 넣는다. 목록은 뒤에서부터 돌므로 Gateway 가 멈춘
 *   뒤에 서버가 닫힌다 — grammy 의 `stop()` 은 `getUpdates` 를 한 번 더 부른다. `close()` 는 범위 밖 요청이나 끝내 오지 않은
 *   기다림이 있으면 던지므로 그 확인이 모든 테스트의 끝에 붙는다.
 * - **기다림**: 시간 상한을 두지 않는다(`api.until`). 끝내 오지 않으면 vitest 의 한도가 멈추고 `close()` 가 무엇을 기다렸는지 말한다.
 * - **"보내지 않았다"**: 업데이트의 처리 경계(`api.handled`)와 run 이 끝난 로그 뒤에 센다. 같은 테스트에서 먼저 "보냈다" 를 본다.
 * - 봇 토큰은 가짜 글자(`FAKE_TOKEN`)다. 실제 토큰·실사용 설정은 읽지 않는다 — 데이터 폴더·HOME 은 `boot` 가 임시로 돌린다.
 */
import fs from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { FAKE_TOKEN, startFakeTelegramApi, type FakeTelegramApi, type FakeUser } from "./fake-telegram-api.js";
import { boot, connectClient, type Booted, type BootOptions } from "./gateway-boot.js";
import { logsOf, useScriptedGateway, type ScriptedClient, type ScriptedGateway } from "./scripted-gateway.js";

/** 소유자의 Telegram id 이자 1:1 대화의 chat id. */
export const OWNER = 7788;
/** 소유자의 1:1 대화(토픽 밖). */
export const DM: FakeUser = { chatId: OWNER };
/** 소유자의 1:1 대화 안 토픽. */
export const ownerTopic = (topicId: number): FakeUser => ({ chatId: OWNER, topicId });
/** 소유자가 아닌 사람의 1:1 대화. */
export const stranger = (id: number): FakeUser => ({ chatId: id });
/** 그룹의 한 사람. */
export const inGroup = (groupId: number, fromId: number): FakeUser => ({ chatId: groupId, fromId, chatType: "supergroup" });
/** 대본 모델이 대본 없이 답하는 글. */
export const MODEL_REPLY = "끝";

/** 이 chat(과 프로젝트)의 Telegram 세션 키 — 저장소가 쓰는 모양. */
export const telegramKey = (chatId: number, projectId: string, topicId?: number): string =>
  normalizeStoreSessionKey(chatIdToSessionKey(chatId, projectId, topicId));

export type TelegramLaunchOptions = {
  /** `channels.telegram` 에 `ownerId` 와 함께 넣을 칸(허용 그룹 등). */
  readonly telegram?: Readonly<Record<string, unknown>>;
  /** 설정 파일의 다른 최상위 칸. */
  readonly config?: Readonly<Record<string, unknown>>;
  /** `getMe` 의 `has_topics_enabled`. */
  readonly topicsEnabled?: boolean;
  /** 설정 파일을 쓴 뒤, 기동 직전(데이터 폴더가 이 기동의 임시 폴더를 가리킬 때) 부른다. */
  readonly prepare?: () => void;
  /** 어댑터가 켜지기 전에 가짜 서버에 할 일 — 첫 요청부터 실패시키기, 밀린 업데이트 넣기 등. */
  readonly beforeLaunch?: (api: FakeTelegramApi) => void;
  /** 기본 `true`: WS 로 프로젝트 `alpha` 를 만든다(`scripted-gateway.launch`). `false` 면 만들지 않는다(깨진 저장소 기동 등). */
  readonly createAlpha?: boolean;
  /** 기본 `true`: 어댑터가 첫 롱폴링을 걸 때까지 기다린다. */
  readonly waitForPolling?: boolean;
  readonly boot?: BootOptions;
};

export type TelegramGateway = Awaited<ReturnType<ReturnType<typeof useTelegramFakeGateway>["launchTelegram"]>>;

/** 테스트 파일 최상위에서 한 번 부른다 — `useScriptedGateway()` 의 훅을 함께 건다. */
export function useTelegramFakeGateway(): ScriptedGateway & {
  launchTelegram: (options?: TelegramLaunchOptions) => ReturnType<typeof launchTelegramWith>;
} {
  const scripted = useScriptedGateway();
  return { ...scripted, launchTelegram: (options = {}) => launchTelegramWith(scripted, options) };
}

function writeConfig(options: TelegramLaunchOptions): void {
  const configPath = getDefaultConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const telegram = { ownerId: OWNER, ...options.telegram };
  fs.writeFileSync(configPath, JSON.stringify({ ...options.config, channels: { telegram } }));
}

async function launchTelegramWith(scripted: ScriptedGateway, options: TelegramLaunchOptions) {
  const api = await startFakeTelegramApi({ ...(options.topicsEnabled !== undefined ? { topicsEnabled: options.topicsEnabled } : {}) });
  // Registered before the Gateway so it runs after the Gateway has stopped (cleanups run from the back).
  scripted.cleanups.push(() => api.close());
  options.beforeLaunch?.(api);
  const bootOptions: BootOptions = {
    ...options.boot,
    telegramLoopbackApiRoot: api.root,
    prepare: () => {
      writeConfig(options);
      options.prepare?.();
      options.boot?.prepare?.();
    },
  };
  const env = { TELEGRAM_BOT_TOKEN: FAKE_TOKEN };
  let app: Booted;
  let client: ScriptedClient;
  if (options.createAlpha === false) {
    app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake", ...env }, bootOptions);
    scripted.cleanups.push(async () => {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    });
    client = await connectClient(app.port);
    scripted.cleanups.push(() => client.close());
  } else {
    ({ app, client } = await scripted.launch(bootOptions, env));
  }
  if (options.waitForPolling !== false) await api.until("어댑터의 첫 롱폴링", () => api.isPolling());

  const count = (event: string): number => logsOf(app, event).length;
  /** 이 로그가 `n` 건이 될 때까지. */
  const logged = (event: string, n = 1) => api.until(`로그 ${event} ${n}건`, () => count(event) >= n);

  /**
   * 사람이 글 하나를 보내고 그 업데이트의 처리가 끝날 때까지. run 을 만드는 글이면 `untilRunsCompleted` 를 따로 기다린다 —
   * run 은 핸들러 밖에서 돈다.
   */
  async function say(user: FakeUser, text: string): Promise<number> {
    const { updateId } = api.say(user, text);
    await api.handled(updateId);
    return updateId;
  }

  /** 지금 화면의 버튼을 글자로 누르고 그 콜백의 처리가 끝날 때까지. */
  async function press(user: FakeUser, label: string): Promise<number> {
    const updateId = api.press(user, label);
    await api.handled(updateId);
    return updateId;
  }

  /** 이 chat 의 그 토픽(없으면 토픽 밖)으로 보낸 `sendMessage` 의 글, 온 순서대로. */
  const sent = (user: FakeUser): string[] =>
    api
      .payloads("sendMessage")
      .filter((p) => p["chat_id"] === user.chatId && p["message_thread_id"] === user.topicId)
      .map((p) => String(p["text"]));

  /** 이 chat(모든 토픽)으로 간 `sendMessage`·`editMessageText` 의 글. */
  const everythingTo = (chatId: number): string[] =>
    [...api.payloads("sendMessage"), ...api.payloads("editMessageText")]
      .filter((p) => p["chat_id"] === chatId)
      .map((p) => String(p["text"]));

  return {
    app,
    client,
    api,
    count,
    logged,
    say,
    press,
    sent,
    everythingTo,
    /** 끝난 run 이 모두 `n` 개가 될 때까지(기동 뒤 누적). */
    untilRunsCompleted: (n: number) => logged("agent.run.completed", n),
    /** 답의 마지막 전송까지 끝난 Telegram run 이 `n` 개가 될 때까지(기동 뒤 누적). */
    untilFinalized: (n: number) => logged("telegram.stream.finalized", n),
    /** 돌고 있는 run 이 없다 — 구간 끝에서 본다. */
    expectIdle: (section: string) => {
      const accepted = count("agent.run.accepted");
      const ended = count("agent.run.completed") + count("agent.run.failed") + count("agent.run.aborted");
      expect(ended, `${section}: 접수된 run 이 모두 끝났다`).toBe(accepted);
    },
  };
}
