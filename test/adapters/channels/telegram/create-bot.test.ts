/**
 * `createTelegramBot` — 테스트용 Bot API 주소는 `http://127.0.0.1:<포트>` 만 받고, 리디렉션은 따라가지 않는다(T-1782, D95·D107).
 *
 * 실제 grammy 를 쓴다(`vi.mock` 없음). 토큰은 가짜 글자이고, 서버는 이 파일이 띄운 `127.0.0.1` 서버뿐이다.
 * grammy 는 `node-fetch` 를 쓰므로 나간 요청은 `globalThis.fetch` 가 아니라 `http.request`·`https.request` 로 센다.
 * 주소가 없을 때의 생성자 인자는 `create-bot-default.test.ts` 가 본다.
 */
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelegramClaimBot } from "../../../../src/adapters/channels/telegram/claim-bot.js";
import { startTelegramOwnerClaim } from "../../../../src/adapters/channels/cli/telegram-claim.js";
import { TelegramApiRootRejectedError, createTelegramBot, telegramFileRoot } from "../../../../src/adapters/channels/telegram/create-bot.js";

const TOKEN = "123456:FAKE-TOKEN-T1782";
const ME = { id: 1, is_bot: true, first_name: "fake", username: "fake_bot" };

type Served = { readonly root: string; readonly hits: string[]; close(): Promise<void> };
const servers: Served[] = [];

async function serve(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Served> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(String(req.url));
    req.resume();
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const served: Served = {
    root: `http://127.0.0.1:${String(port)}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  servers.push(served);
  return served;
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** `status` 로 `target` 의 같은 경로(토큰이 든 경로)를 가리키는 서버. */
const serveRedirect = (status: number, target: Served): Promise<Served> =>
  serve((req, res) => {
    res.writeHead(status, { location: `${target.root}${String(req.url)}` });
    res.end();
  });

async function failureOfCall(call: () => Promise<unknown>): Promise<Error & { error?: { message?: string } }> {
  try {
    await call();
  } catch (err) {
    if (err instanceof Error) return err;
  }
  throw new Error("호출이 실패하지 않았다");
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
});

describe("주소 판정 (T1·T2)", () => {
  it("T1 K1 허용한 주소의 서버로 요청이 가고 정상 응답은 성공한다", async () => {
    const server = await serve((_req, res) => json(res, 200, { ok: true, result: ME }));
    const request = vi.spyOn(http, "request");
    expect((await createTelegramBot(TOKEN, server.root).api.getMe()).username).toBe("fake_bot");
    expect(server.hits).toEqual([`/bot${TOKEN}/getMe`]);
    // T2 가 쓰는 감시가 grammy 의 요청을 실제로 본다.
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(["http://127.0.0.1:1", "http://127.0.0.1:80", "http://127.0.0.1:65535"])("T1 K1 %s 는 받는다", (root) => {
    expect(() => createTelegramBot(TOKEN, root)).not.toThrow();
  });

  it("T-2229 파일 주소도 여기서 정한다 — 주소가 없으면 실제 Bot API, 있으면 허용한 주소다", () => {
    expect(telegramFileRoot(TOKEN)).toBe(`https://api.telegram.org/file/bot${TOKEN}`);
    expect(telegramFileRoot(TOKEN, "http://127.0.0.1:8080")).toBe(`http://127.0.0.1:8080/file/bot${TOKEN}`);
  });

  it.each([
    "",
    " ",
    "https://127.0.0.1:8080",
    "HTTP://127.0.0.1:8080",
    "http://localhost:8080",
    "http://127.0.0.2:8080",
    "http://0.0.0.0:8080",
    "http://[::1]:8080",
    "http://127.1:8080",
    "http://2130706433:8080",
    "http://0127.0.0.1:8080",
    "http://127.0.0.1",
    "http://127.0.0.1:",
    "http://127.0.0.1:0",
    "http://127.0.0.1:65536",
    "http://127.0.0.1:99999",
    "http://127.0.0.1:08080",
    "http://127.0.0.1:8080/",
    "http://127.0.0.1:8080/x",
    "http://127.0.0.1:8080?a=1",
    "http://127.0.0.1:8080#f",
    " http://127.0.0.1:8080",
    "http://127.0.0.1:8080 ",
    "http://127.0.0.1:8080\n",
    "http://user@127.0.0.1:8080",
    "http://127.0.0.1:8080@example.invalid",
    "http://127.0.0.1.example.invalid:8080",
    "http://api.telegram.org",
    "https://api.telegram.org",
  ])("T2 K1·K3 %j 는 요청 없이 고정 문구로 거부한다", (root) => {
    const requests = [vi.spyOn(http, "request"), vi.spyOn(https, "request")];
    for (const create of [createTelegramBot, createTelegramClaimBot, telegramFileRoot]) {
      let thrown: unknown;
      try {
        create(TOKEN, root);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(TelegramApiRootRejectedError);
      // 고정 문구라 받은 값이 들어갈 자리가 없다.
      expect((thrown as Error).message).toBe(
        "Telegram API root rejected: it must be plain HTTP on the IPv4 loopback address with a port",
      );
      expect(inspect(thrown, { depth: Infinity })).not.toContain(TOKEN);
      if (root.trim().length > 0) expect((thrown as Error).message).not.toContain(root.trim());
    }
    for (const request of requests) expect(request).not.toHaveBeenCalled();
  });
});

describe("리디렉션 (T3)", () => {
  it.each([301, 302, 303, 307, 308])("T3 K2 리디렉션 %i 은 두 번째 서버에 닿지 않는다", async (status) => {
    const second = await serve((_req, res) => json(res, 200, { ok: true, result: ME }));
    const first = await serveRedirect(status, second);
    const { api } = createTelegramBot(TOKEN, first.root);
    for (const call of [() => api.getMe(), () => api.raw.sendMessage({ chat_id: 1, text: "x" })]) {
      const err = await failureOfCall(call);
      expect(err.message).not.toContain(TOKEN);
      // 막힌 이유가 리디렉션이다 — 다른 실패가 요청 0건을 만든 것이 아니다.
      expect(err.error?.message).toContain("redirect mode is set to error");
    }
    expect(first.hits).toEqual([`/bot${TOKEN}/getMe`, `/bot${TOKEN}/sendMessage`]);
    expect(second.hits).toEqual([]);
  });
});

describe("owner 확인의 오류 글 (T6)", () => {
  const failures: ReadonlyArray<readonly [string, () => Promise<Served>]> = [
    ["401", () => serve((_req, res) => json(res, 401, { ok: false, error_code: 401, description: "Unauthorized" }))],
    [
      "연결 거부",
      async () => {
        const server = await serve((_req, res) => json(res, 200, { ok: true, result: ME }));
        await server.close();
        return server;
      },
    ],
    [
      "막힌 리디렉션",
      async () => serveRedirect(307, await serve((_req, res) => json(res, 200, { ok: true, result: ME }))),
    ],
  ];

  it.each(failures)("T6 K6 getMe 가 %s 로 실패해도 화면에 갈 오류 글에 토큰이 없다", async (_name, start) => {
    const server = await start();
    const message = await new Promise<string>((resolve, reject) => {
      startTelegramOwnerClaim(createTelegramClaimBot(TOKEN, server.root), {
        code: "K7QF2MSX",
        onUsername: () => reject(new Error("getMe 가 성공했다")),
        onCandidate: () => reject(new Error("owner 를 잡았다")),
        onError: resolve,
        onStopFailed: () => reject(new Error("stop() 이 실패했다")),
      });
    });
    expect(message).toContain("getMe");
    expect(message).not.toContain(TOKEN);
  });
});
