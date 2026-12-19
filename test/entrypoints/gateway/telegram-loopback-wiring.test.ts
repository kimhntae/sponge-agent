/**
 * 테스트용 Telegram Bot API 주소가 `GatewayHost` 에서 봇까지 가고, 설정·환경 변수로는 바뀌지 않는다(T-1782, D95).
 *
 * 실제 조립을 띄운다. 주소를 받은 봇은 실제 grammy 로 이 파일의 `127.0.0.1` 서버와 말하고, 주소를 받지 않은 봇은 대역이다 —
 * 실제 grammy 로 만들면 `api.telegram.org` 로 나가기 때문이다. 토큰은 가짜 글자다.
 */
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramApiRootRejectedError } from "../../../src/adapters/channels/telegram/create-bot.js";
import { getDefaultConfigPath } from "../../../src/platform/config/default-paths.js";
import { boot, type Booted } from "../../helpers/gateway-boot.js";

const TOKEN = "123456:FAKE-TOKEN-T1782";

/** `new Bot(…)` 이 받은 인자들. */
const made = vi.hoisted(() => ({ args: [] as unknown[][] }));

vi.mock("grammy", async (importOriginal) => {
  const real = await importOriginal<typeof import("grammy")>();
  const { mockBot } = await import("../../helpers/telegram-grammy-mock.js");
  return {
    ...real,
    Bot: vi.fn().mockImplementation(function (...args: ConstructorParameters<typeof real.Bot>) {
      made.args.push(args);
      return args.length > 1 ? new real.Bot(...args) : mockBot;
    }),
  };
});

const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  made.args.length = 0;
  // 기동 중의 다른 확인(모델 목록 등)이 밖으로 나가지 않게 한다. grammy 는 이 fetch 를 쓰지 않는다.
  const blocked = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("테스트는 밖으로 요청하지 않는다"));
  cleanups.push(() => blocked.mockRestore());
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function launch(env: Readonly<Record<string, string>>, options: Parameters<typeof boot>[1]): Promise<Booted> {
  const app = await boot({ TELEGRAM_BOT_TOKEN: TOKEN, ...env }, options);
  cleanups.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  return app;
}

describe("Telegram 테스트 주소의 배선 (T7·T8)", () => {
  it("T7 K7 GatewayHost 로 넘긴 주소의 서버가 봇의 요청을 받고, 로그에 토큰이 없다", async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      const method = String(req.url).split("/").pop() ?? "";
      hits.push(String(req.url));
      req.resume();
      const answer = (result: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      };
      if (method === "getMe") return answer({ id: 1, is_bot: true, first_name: "fake", username: "fake_bot" });
      // 새 글이 없는 롱폴링 — 조금 기다렸다 빈 목록으로 답한다.
      if (method === "getUpdates") return void setTimeout(() => answer([]), 20);
      answer(true);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    // Gateway 정리보다 먼저 등록해 나중에 닫는다 — grammy 는 끝낼 때 `getUpdates` 를 한 번 더 부른다.
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const root = `http://127.0.0.1:${String((server.address() as net.AddressInfo).port)}`;

    const app = await launch({}, { telegramLoopbackApiRoot: root });
    await vi.waitFor(() => {
      expect(hits).toContain(`/bot${TOKEN}/getMe`);
      expect(hits).toContain(`/bot${TOKEN}/getUpdates`);
    }, 10_000);
    expect(made.args).toEqual([[TOKEN, { client: { apiRoot: root, baseFetchConfig: { redirect: "error" } } }]]);
    expect(JSON.stringify([app.logs(), app.stderr])).not.toContain(TOKEN);
  });

  it("T7·T8 K4·K8 주소를 넘기지 않으면 비슷한 설정·환경 값이 있어도 new Bot(token) 이다", async () => {
    const elsewhere = "http://127.0.0.1:9";
    await launch(
      {
        TELEGRAM_API_ROOT: elsewhere,
        TELEGRAM_LOOPBACK_API_ROOT: elsewhere,
        SPONGE_TELEGRAM_API_ROOT: elsewhere,
        SPONGE_TELEGRAM_LOOPBACK_API_ROOT: elsewhere,
      },
      {
        prepare: () => {
          const configPath = getDefaultConfigPath();
          fs.mkdirSync(path.dirname(configPath), { recursive: true });
          const telegram = { ownerId: 7300, apiRoot: elsewhere, loopbackApiRoot: elsewhere, telegramLoopbackApiRoot: elsewhere };
          fs.writeFileSync(configPath, JSON.stringify({ telegramLoopbackApiRoot: elsewhere, channels: { telegram } }));
        },
      },
    );
    expect(made.args).toEqual([[TOKEN]]);
    expect(made.args[0]).toHaveLength(1);
  });
});

describe("조립의 거부 (K1)", () => {
  it("K1·K3 허용하지 않는 주소는 어댑터를 만들 때 봇 없이 거부한다", async () => {
    const { TelegramChannelAdapter } = await import("../../../src/adapters/channels/telegram/adapter.js");
    // 거부는 생성자의 첫 줄이라 나머지 옵션은 읽히지 않는다.
    const options = { token: TOKEN, loopbackApiRoot: "http://localhost:4321" } as never;
    expect(() => new TelegramChannelAdapter(options)).toThrow(TelegramApiRootRejectedError);
    expect(made.args).toEqual([]);
  });
});
