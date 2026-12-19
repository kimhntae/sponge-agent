/**
 * T-138 L20·L21 — a local model server that is off, or that accepts the connection and never answers, must not
 * break or stall the model list: the built-in fallback (empty for a local server) comes back, with no throw.
 * Real loopback sockets only.
 */
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { createProfileFetcher } from "../../../src/app/bootstrap/model-selection.js";
import type { SpongeEnv } from "../../../src/platform/config/env.js";

const sockets: net.Socket[] = [];
const hanging = net.createServer((socket) => void sockets.push(socket));
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => hanging.close(() => resolve()));
});

async function closedPortUrl(): Promise<string> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}

const fetcherFor = (baseUrl: string) =>
  createProfileFetcher({
    env: {
      providers: { ollama: true },
      providerModels: {},
      providerSettings: { ollama: { baseUrl } },
    } as unknown as SpongeEnv,
    configPath: "/nonexistent/sponge.config.json",
  });

describe("T-138 서버 꺼짐", () => {
  it("T-138 L20 닫힌 포트의 로컬 서버: 목록 조회가 throw 없이 빈 목록(fallback)을 돌려준다", async () => {
    await expect(fetcherFor(await closedPortUrl())()).resolves.toEqual([]);
  });

  it("T-138 L21 연결은 받고 응답하지 않는 서버: 6초 이하에 fallback 으로 끝난다", async () => {
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(hanging.address() as AddressInfo).port}/v1`;
    const started = Date.now();
    await expect(fetcherFor(url)()).resolves.toEqual([]);
    expect(Date.now() - started).toBeLessThanOrEqual(6_000);
  }, 15_000);
});
