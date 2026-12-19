/**
 * T-2009 실제 소켓의 연결 실패 — 진짜 undici 가 내는 코드가 `connect-failure.ts` 의 표와 맞는지 본다. §5 N1~N3.
 *
 * 로컬 서버(127.0.0.1)에 붙어야 하므로 이 파일에서만 주소 정책을 끈다(`fetch-guard-mutation.test.ts` 와 같은 방법).
 * 인증서 오류는 저장소에 개인 키를 두지 않으려고 여기서 만들지 않는다 — 코드 표(K1)와 모델 실측이 본다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";

vi.mock("../../../../src/core/security/ip-policy.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../src/core/security/ip-policy.js")>();
  return { ...original, isBlockedAddress: () => false };
});

import { createGuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return (address satisfies AddressInfo).port;
}

async function failureOf(url: string): Promise<unknown> {
  const guard = createGuardedFetch({ resolve: async () => ["127.0.0.1"] });
  try {
    return await guard.fetch({ url, maxRedirects: 0, timeoutMs: 5_000 }).then(() => "answered", (error: unknown) => error);
  } finally {
    await guard.close();
  }
}

describe("실제 소켓의 연결 실패", () => {
  it("N1 닫힌 포트 → refused", async () => {
    const server = createServer();
    const port = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await failureOf(`http://shop.test:${String(port)}/`)).toMatchObject({ name: "ConnectFailedError", kind: "refused", hostname: "shop.test" });
  });

  it("N2 받자마자 끊는 서버 → closed", async () => {
    const server = createServer((socket) => socket.destroy());
    servers.push(server);
    const port = await listen(server);
    expect(await failureOf(`http://shop.test:${String(port)}/`)).toMatchObject({ name: "ConnectFailedError", kind: "closed" });
  });

  it("N3 평문 서버에 https → tls", async () => {
    const server = createHttpServer((_req, res) => res.end("plain"));
    servers.push(server);
    const port = await listen(server);
    expect(await failureOf(`https://shop.test:${String(port)}/`)).toMatchObject({ name: "ConnectFailedError", kind: "tls" });
  });
});
