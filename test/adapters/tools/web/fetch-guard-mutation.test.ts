/**
 * M1 변이 검사 — 가드 테스트가 차단 정책에 실제로 기대는지 확인한다.
 *
 * `isBlockedAddress` 를 "아무것도 막지 않음"으로 바꾼 상태에서는 `fetch-guard.test.ts` 의 G3~G6 이 막던
 * 요청이 실제로 로컬 서버에 닿아야 한다. 닿는다면 그 테스트들의 초록은 정책 덕분이지, 우연히 연결이
 * 실패해서가 아니다. 덤으로 "검사한 주소로 접속한다"의 양성 대조도 된다: `pinned.test` 라는 이름이
 * 주입한 resolve 가 준 127.0.0.1 로 붙고, Host 헤더는 원래 이름을 유지한다.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../../../../src/core/security/ip-policy.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../src/core/security/ip-policy.js")>();
  return { ...original, isBlockedAddress: () => false };
});

import { createGuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";

let server: Server;
let port = 0;
const hosts: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hosts.push(req.headers.host ?? "");
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `http://127.0.0.1:${String(port)}/final` });
      res.end();
      return;
    }
    res.end(`reached ${req.url ?? ""}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  port = (address satisfies AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("M1 정책을 끄면 가드가 막던 요청이 통과한다", () => {
  it("M1 G4 와 같은 입력(127.0.0.1 로 풀리는 이름)이 서버에 닿고, Host 는 원래 이름 그대로", async () => {
    const guard = createGuardedFetch({ resolve: async () => ["127.0.0.1"] });
    try {
      const { response } = await guard.fetch({ url: `http://pinned.test:${String(port)}/`, maxRedirects: 0, timeoutMs: 2_000 });
      expect(response.status).toBe(200);
      expect(hosts).toContain(`pinned.test:${String(port)}`);
    } finally {
      await guard.close();
    }
  });

  it("M1 G3 와 같은 입력(사설 주소가 섞인 응답)이 차단되지 않는다", async () => {
    const guard = createGuardedFetch({ resolve: async () => ["127.0.0.1", "10.0.0.1"] });
    try {
      const { response } = await guard.fetch({ url: `http://mixed.test:${String(port)}/`, maxRedirects: 0, timeoutMs: 2_000 });
      expect(response.status).toBe(200);
    } finally {
      await guard.close();
    }
  });

  it("M1 G5 와 같은 입력(IP 리터럴)이 서버에 닿는다", async () => {
    const guard = createGuardedFetch({ resolve: async () => [] });
    try {
      const { response } = await guard.fetch({ url: `http://127.0.0.1:${String(port)}/`, maxRedirects: 0, timeoutMs: 2_000 });
      expect(response.status).toBe(200);
    } finally {
      await guard.close();
    }
  });

  it("M1 G6 와 같은 입력(사설 IP 리터럴로의 리다이렉트)이 2홉까지 따라간다", async () => {
    const guard = createGuardedFetch({ resolve: async () => ["127.0.0.1"] });
    try {
      const { response, finalUrl } = await guard.fetch({ url: `http://pinned.test:${String(port)}/redirect`, maxRedirects: 3, timeoutMs: 2_000 });
      expect(finalUrl).toBe(`http://127.0.0.1:${String(port)}/final`);
      expect(await new Response(response.body).text()).toBe("reached /final");
    } finally {
      await guard.close();
    }
  });
});
