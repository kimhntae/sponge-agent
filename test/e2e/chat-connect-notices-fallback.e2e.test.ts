import { describe, it, expect } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { WebSocketServer } from "ws";
import { CONNECT_NOTICES_ENV } from "../../src/entrypoints/cli/connect-notices.js";
import type { ChatConnectNotice } from "../../src/contracts/channels/chat-connect-notices.js";

/**
 * T-1849 — `sponge chat` 은 접속 줄·⚠ 경고를 stderr 에 찍지 않고 CLI 자식 화면에만 넘긴다. 화면이 그 줄을 그리지 못하고
 * 끝나면(여기서는 Gateway 에 붙지 못함) CLI 자식이 stderr 로 한 번 낸다. 실제 CLI 진입점(`src/entrypoints/cli/index.ts`)을
 * tsx 로 띄운다 — stdio 가 파이프라 TTY 가 아니다(화면 없음 → 시작 때 한 번, 연결 실패에서 다시 찍지 않는다).
 * 데이터·홈은 격리하고, 포트는 열었다 닫아 아무도 듣지 않는 것을 쓴다.
 */
const ROOT = path.resolve(import.meta.dirname, "../..");
const TSX = path.join(ROOT, "node_modules/tsx/dist/cli.mjs");
const ENTRY = path.join(ROOT, "src/entrypoints/cli/index.ts");

const FIRST_PROJECT = "[sponge] ⚠ 첫 프로젝트 줄 (이미 찍힘)";
const CONNECTED = "[sponge] Gateway 연결됨 (세션 모드)";
const WARNING = "⚠ telegram 폴링이 멈췄습니다 — 메시지를 받지 못합니다. 로그를 확인하세요: /l/gateway.log";
const NOTICES: ChatConnectNotice[] = [
  { text: FIRST_PROJECT, severity: "warning", printed: true },
  { text: CONNECTED, severity: "info" },
  { text: WARNING, severity: "warning" },
];

const REFUSAL = "⚠️ 프로젝트 목록(projects.json)을 읽을 수 없어 대역이 거절함";
const SESSION_INIT_FAILED = "Gateway 에 연결했지만 대화를 열지 못했습니다: ";

/**
 * T-1851 — 연결은 받고 `session.init` 만 거절하는 최소 Gateway 대역. 실제 Gateway 가 projects.json 을 못 읽을 때 보내는
 * 모양(`ok: true` 응답의 payload 가 `{ ok: false, reason }`)을 그대로 낸다. 다른 요청은 답하지 않는다.
 */
async function refusingGateway(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as { type?: string; id?: string; method?: string };
      if (frame.type !== "req") return;
      if (frame.method === "connect") socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
      if (frame.method === "session.init") {
        socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: { ok: false, reason: REFUSAL } }));
      }
    });
  });
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// 비동기로 띄운다 — spawnSync 는 워커의 이벤트 루프를 막아 vitest RPC 가 타임아웃난다(command-dispatch 와 같은 이유).
function runCli(port: number) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-connect-fallback-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-connect-fallback-home-"));
  const env = {
    ...process.env,
    HOME: home,
    LC_ALL: "ko_KR.UTF-8",
    SPONGE_DATA_DIR: dataDir,
    PORT: String(port),
    [CONNECT_NOTICES_ENV]: JSON.stringify(NOTICES),
  };
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [TSX, ENTRY], { encoding: "utf-8", timeout: 25_000, env }, (error, stdout, stderr) => {
      if (!error) return resolve({ status: 0, stdout, stderr });
      const { code, killed, signal } = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: NodeJS.Signals | null };
      if (typeof code === "number") return resolve({ status: code, stdout, stderr });
      const how = killed ? `25초 한도 안에 끝나지 않아 ${signal ?? "SIGTERM"} 로 죽였다(시간 초과)` : `신호 ${String(signal)} 로 끝났다`;
      reject(new Error(`cli/index.ts — ${how}\n--- stdout ---\n${stdout.slice(0, 2000)}\n--- stderr ---\n${stderr.slice(0, 2000)}`));
    });
  });
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe("T-1849 CLI 자식 — 화면이 그리지 못한 접속 줄은 stderr 로 한 번", () => {
  it("T-1849 CN-28 Gateway 에 붙지 못하면(비 TTY) 종료 코드 1, stderr 에 접속 줄·⚠ 각 한 번 그 뒤 연결 실패 안내 — 이미 찍힌 첫 프로젝트 줄은 다시 없다", async () => {
    const { status, stdout, stderr } = await runCli(await closedPort());
    expect(status).toBe(1);
    expect(count(stderr, CONNECTED)).toBe(1);
    expect(count(stderr, WARNING)).toBe(1);
    expect(stderr).not.toContain(FIRST_PROJECT);
    const failed = stderr.indexOf("gateway에 연결할 수 없습니다");
    expect(failed).toBeGreaterThan(-1);
    expect(stderr.indexOf(WARNING)).toBeLessThan(failed);
    // T-1851 — 진짜 연결 실패에는 "연결은 됐다" 는 안내가 없다.
    expect(stderr).not.toContain("대화를 열지 못했습니다");
    expect(stdout).not.toContain(CONNECTED);
    expect(stdout).not.toContain(WARNING);
  }, 30_000);

  it("T-1851 CN-31 연결은 됐는데 session.init 이 거절되면 연결 실패라고 말하지 않는다 — 종료 코드 1, 접속 줄·⚠ 각 한 번 그 뒤 거절 안내와 사유", async () => {
    const gateway = await refusingGateway();
    try {
      const { status, stderr } = await runCli(gateway.port);
      expect(status).toBe(1);
      const refused = stderr.indexOf(SESSION_INIT_FAILED + REFUSAL);
      expect(refused).toBeGreaterThan(-1);
      expect(stderr).not.toContain("gateway에 연결할 수 없습니다");
      expect(stderr).not.toContain("자동으로 시작됩니다");
      expect(stderr).not.toContain("pnpm gateway");
      expect(count(stderr, CONNECTED)).toBe(1);
      expect(count(stderr, WARNING)).toBe(1);
      expect(stderr).not.toContain(FIRST_PROJECT);
      expect(stderr.indexOf(CONNECTED)).toBeLessThan(refused);
      expect(stderr.indexOf(WARNING)).toBeLessThan(refused);
    } finally {
      await gateway.close();
    }
  }, 30_000);
});
