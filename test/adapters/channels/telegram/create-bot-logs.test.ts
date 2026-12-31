/**
 * Telegram 실패 로그에 봇 토큰이 없다(T-1782, D107) — 실제 grammy 가 낸 401·409·연결 거부·막힌 리디렉션으로 본다.
 *
 * grammy 의 `HttpError` 는 안쪽 `error` 에 토큰이 든 주소를 담는다. 우리 로그가 오류 객체를 통째로 쓰면 토큰이 샌다.
 * 로그는 `inspect` 로 끝까지 펼쳐 본다 — `JSON.stringify` 는 오류 객체의 글을 빠뜨릴 수 있다.
 * 토큰은 가짜 글자이고, 서버는 이 파일이 띄운 `127.0.0.1` 서버뿐이다.
 */
import { CLI_OWNER_COMMANDS } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import http from "node:http";
import type net from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { TelegramChannelAdapter } from "../../../../src/adapters/channels/telegram/adapter.js";
import { createTelegramBot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { bindInboundScreen } from "../../../../src/app/auto-reply/inbound-scan.js";
import { AutoReplyPipeline } from "../../../../src/app/auto-reply/pipeline.js";
import { errorMessage } from "../../../../src/contracts/errors.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

const TOKEN = "123456:FAKE-TOKEN-T1782";
const OWNER = 7300;
const ME = { id: 1, is_bot: true, first_name: "fake", username: "fake_bot" };

type Failure = "401" | "409" | "연결 거부" | "막힌 리디렉션";
const FAILURES: readonly Failure[] = ["401", "409", "연결 거부", "막힌 리디렉션"];

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; root: string }> {
  const server = http.createServer((req, res) => {
    req.resume();
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => shut(server));
  return { server, root: `http://127.0.0.1:${String((server.address() as net.AddressInfo).port)}` };
}

const shut = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/**
 * 연결(`getMe`·`deleteWebhook`)은 성공하고 그 밖의 메서드는 `failure` 로 실패하는 서버. grammy 는 `getMe` 의 전송 실패를
 * 끝없이 다시 시도하므로 폴링까지 가게 둔다. 연결 거부는 `deleteWebhook` 에 답한 뒤 서버를 닫아 만든다.
 */
async function failingApi(failure: Failure): Promise<{ root: string; second: string[]; closed: Promise<void> }> {
  const second: string[] = [];
  const target = await listen((req, res) => {
    second.push(String(req.url));
    json(res, 200, { ok: true, result: true });
  });
  let markClosed = (): void => undefined;
  const closed = new Promise<void>((resolve) => { markClosed = resolve; });
  const api = await listen((req, res) => {
    const method = String(req.url).split("/").pop();
    if (method === "getMe") return json(res, 200, { ok: true, result: ME });
    if (method === "deleteWebhook") {
      if (failure === "연결 거부") res.once("finish", () => void shut(api.server).then(markClosed));
      return json(res, 200, { ok: true, result: true });
    }
    if (failure === "401") return json(res, 401, { ok: false, error_code: 401, description: "Unauthorized" });
    if (failure === "409") {
      return json(res, 409, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" });
    }
    if (failure === "막힌 리디렉션") {
      res.writeHead(307, { location: `${target.root}${String(req.url)}` });
      res.end();
      return;
    }
    // 연결 거부: 서버가 닫히기 전에 온 요청(명령 메뉴 등록)도 응답 없이 끊는다.
    res.destroy();
  });
  return { root: api.root, second, closed };
}

async function until(what: string, probe: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`기다림 초과: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const expanded = (value: unknown): string => inspect(value, { depth: Infinity, maxArrayLength: null, maxStringLength: null });

describe("실패 로그에 토큰이 없다 (T5)", () => {
  it.each(FAILURES)("T5 K5 어댑터의 폴링·전송 로그와 health — %s", async (failure) => {
    const { root, second, closed } = await failingApi(failure);
    const logger = new InMemoryStructuredLogger();
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
    const waits: Array<() => void> = [];
    const told: string[] = [];
    const adapter = new TelegramChannelAdapter({
      cliCommands: CLI_OWNER_COMMANDS,
      token: TOKEN,
      loopbackApiRoot: root,
      locale: "ko",
      runtime,
      pipeline: new AutoReplyPipeline(runtime),
      executor: { execute: () => Promise.reject(new Error("모델을 부르지 않는다")) },
      screenInbound: bindInboundScreen(undefined, logger),
      logger,
      ownerId: OWNER,
      // 한 번 다시 시작한 뒤 굳는다 — 대기는 테스트가 깨운다.
      pollingRestart: { maxRestarts: 1, baseDelayMs: 1, maxDelayMs: 1 },
      pollingTimers: { set: (fn) => (waits.push(fn), {}) },
      onReceiveFailed: (error) => void told.push(error),
    });
    const has = (event: string): boolean => logger.snapshot().some((entry) => entry.event === event);

    await adapter.start();
    const answered = failure === "401" || failure === "409";
    if (answered) {
      await until("폴링 재시작 로그", () => has("telegram.polling.restarting"));
      waits.shift()!();
      await until("폴링 실패 로그", () => has("telegram.polling.failed"));
      expect(told).toHaveLength(1);
    } else {
      await until("받아오기 실패 로그", () => has("telegram.polling.fetch_failed"));
    }
    if (failure === "연결 거부") await closed;
    await until("명령 메뉴 실패 로그", () => has("telegram.command_menu.failed"));
    const health = adapter.health();
    expect(health.lastError).toBeTruthy();

    const thrown: string[] = [];
    const note = (err: unknown): void => void thrown.push(errorMessage(err));
    await adapter.sendText("본문", { channelId: String(OWNER), sessionKey: String(OWNER) } as never).catch(note);
    await adapter.notifyOwner("알림").catch(note);
    // 서버가 실패하는 동안의 종료도 본다 — grammy 는 끝낼 때 `getUpdates` 를 한 번 더 부른다.
    await adapter.stop().catch(note);

    expect(expanded([logger.snapshot(), health, told, thrown])).not.toContain(TOKEN);
    if (!answered) {
      // T-2138: 실제 node-fetch 오류(문구에 토큰 주소가 있다)에서 이름만, 있으면 코드까지 남는다.
      const lost = logger.snapshot().filter((e) => e.event === "telegram.polling.fetch_failed" || e.event === "telegram.send.transport_error");
      expect(new Set(lost.map((e) => e.event)).size).toBe(2);
      for (const entry of lost) {
        expect(entry["causeName"]).toBe("FetchError");
        if (failure === "연결 거부") expect(entry["causeCode"]).toMatch(/^E[A-Z]+$/);
      }
    }
    expect(second).toEqual([]);
  });

  it.each(FAILURES)("T5 K5 토픽 실패의 failureFields 로그는 kind·errorCode 만 낸다 — %s", async (failure) => {
    const { root, second, closed } = await failingApi(failure);
    const { api } = createTelegramBot(TOKEN, root);
    if (failure === "연결 거부") {
      await api.deleteWebhook();
      await closed;
    }
    const logger = new InMemoryStructuredLogger();
    const topics = new TelegramProjectTopics({
      api,
      logger,
      bindings: { resolve: () => undefined, list: () => ({}), clear: () => undefined, bind: () => true },
      held: new TelegramHeldTurns({ nowMs: () => 0 }),
    });

    await topics.createTopic(OWNER, "alpha");
    await topics.renameTopic(OWNER, 5, "alpha");
    await topics.deleteTopic(OWNER, 5);
    await topics.notify(OWNER, 5, "알림");
    await topics.isTopicGone(OWNER, 5);

    const fields =
      failure === "401" || failure === "409" ? { kind: "api_error", errorCode: Number(failure) } : { kind: "transport" };
    const logs = logger.snapshot();
    expect(logs.map((entry) => entry.event)).toEqual([
      "telegram.topic.create_failed",
      "telegram.topic.rename_failed",
      "telegram.topic.delete_failed",
      "telegram.topic.notify_failed",
      "telegram.topic.alive_check_failed",
    ]);
    for (const entry of logs) {
      const { kind, errorCode } = entry as Record<string, unknown>;
      expect({ kind, ...(errorCode !== undefined ? { errorCode } : {}) }).toEqual(fields);
      expect(entry).not.toHaveProperty("error");
    }
    expect(expanded(logs)).not.toContain(TOKEN);

    // 양성 확인: 같은 실패의 오류 객체를 통째로 펼치면 전송 실패에는 토큰이 있다 — 위의 "없다"가 헛검사가 아니다.
    const raw: unknown = await api.setMyCommands([]).then(() => undefined, (err: unknown) => err);
    expect(expanded(raw).includes(TOKEN)).toBe(fields.kind === "transport");
    expect(second).toEqual([]);
  });
});
