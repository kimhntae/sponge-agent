/**
 * Gateway 기동 — 관리 RPC 의 **성공 경로**와 그 응답의 칸. 실제 조립(`entrypoints/gateway/start.ts`)을 임시 데이터 폴더로 띄운다.
 *
 * `gateway-boot.e2e.test.ts` 는 광고 목록(E1)과 오류 응답(E4·E4b)만 본다. 여기는 그 옆에서 조립이 주입하는 것만 본다:
 * - RPC-02·04: `agents.*`(쓰기)와 `agent.identity.get`(읽기)이 **같은 설정 파일**을 보는가 (2026-08-29: 읽기가 `process.cwd()` 를 봐서
 *   쓴 값이 어디에도 안 보였다). identity 통째 교체 같은 핸들러 단독 의미는 `method-handlers.test.ts` 가 고정한다.
 * - RPC-05: `sessions.patch` 의 편집 메타가 Gateway 를 다시 띄워도 남고 파생 필드는 그대로인가.
 * - 관리 RPC 성공 응답의 칸: run 2회 뒤 status·usage.get·sessions.list·models.list·agents.list 가 클라이언트가 읽는 칸을 채우는가.
 *
 * 환경: API 키·Telegram 토큰 없음. 관리 RPC 칸 확인만 가짜 키 + `fetch` 대역(Anthropic 요청에 정상 스트림으로 답한다)으로 run 을 돌린다.
 * 외부 호출은 나가지 않는다.
 */
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { startGateway } from "../../src/entrypoints/gateway/start.js";
import { boot, connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { parseGatewayStatus } from "../../src/contracts/gateway/payloads.js";
import { RecordingLogSink } from "../helpers/log-sink.js";

const ANTHROPIC_HOST = "https://api.anthropic.com/";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;

/** Anthropic 스트림 한 턴: 텍스트 한 줄, 입력 7·출력 5 토큰. */
function anthropicStream(text: string): Response {
  const events: Array<[string, unknown]> = [
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, usage: { input_tokens: 7, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  const body = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

let fetchSpy: MockInstance<typeof fetch>;
const outbound: string[] = [];
beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    outbound.push(url);
    if (url.startsWith(ANTHROPIC_HOST) && url.includes("/v1/messages")) return anthropicStream("pong");
    return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  });
});
afterAll(() => fetchSpy.mockRestore());

describe("Gateway 기동 — agents CRUD 와 agent.identity.get (TC-RPC-02·04)", () => {
  it("RPC-02·04 CRUD 왕복이 설정 파일에 반영되고 agent.identity.get 이 재시작 없이 같은 값을 읽는다", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    const configFile = dataLayout(app.dataDir).configFile;
    const fileProfile = (): Record<string, unknown> | undefined => {
      const parsed = JSON.parse(fs.readFileSync(configFile, "utf8")) as { agents?: { list?: Array<Record<string, unknown>> } };
      return parsed.agents?.list?.find((agent) => agent["id"] === "tc-writer");
    };
    const identityOf = async (): Promise<Frame> => {
      const response = await client.request("agent.identity.get", { agentId: "tc-writer" });
      expect(failureOf(response), "agent.identity.get").toBeUndefined();
      return response["payload"] as Frame;
    };
    const listedProfile = async (): Promise<Frame | undefined> => {
      const response = await client.request("agents.list");
      expect(failureOf(response), "agents.list").toBeUndefined();
      return (response["payload"] as { agents: Frame[] }).agents.find((agent) => agent["id"] === "tc-writer");
    };
    try {
      expect(await listedProfile()).toBeUndefined();

      const created = await client.request("agents.create", { agentId: "tc-writer", identity: { name: "글쓰기", emoji: "✍️" } });
      expect(failureOf(created), "agents.create").toBeUndefined();
      expect((await listedProfile())?.["identity"]).toEqual({ name: "글쓰기", emoji: "✍️" });
      // The file, not memory, holds the profile — the assembly injected the path the handlers write to.
      expect(fileProfile()?.["identity"]).toEqual({ name: "글쓰기", emoji: "✍️" });
      expect(await identityOf()).toMatchObject({ agentId: "tc-writer", name: "글쓰기", emoji: "✍️" });

      const updated = await client.request("agents.update", { agentId: "tc-writer", identity: { name: "작가" } });
      expect(failureOf(updated), "agents.update").toBeUndefined();
      // identity is replaced as a whole: the emoji not sent this time is gone, the id stays.
      const afterUpdate = await listedProfile();
      expect(afterUpdate).toMatchObject({ id: "tc-writer", identity: { name: "작가" } });
      expect(afterUpdate?.["identity"]).toEqual({ name: "작가" });
      expect(fileProfile()?.["identity"]).toEqual({ name: "작가" });
      // No restart in between: the read sees the update at once (no boot snapshot).
      const renamed = await identityOf();
      expect(renamed["name"]).toBe("작가");
      expect(renamed["emoji"]).toBeUndefined();

      const deleted = await client.request("agents.delete", { agentId: "tc-writer" });
      expect(failureOf(deleted), "agents.delete").toBeUndefined();
      expect(await listedProfile()).toBeUndefined();
      expect(fileProfile()).toBeUndefined();
      expect((await identityOf())["name"]).not.toBe("작가");

      const reads = app.logs().filter((entry) => entry.event === "gateway.agent.identity.get" && entry["agentId"] === "tc-writer");
      expect(reads.map((entry) => entry["found"])).toEqual([true, true, false]);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("Gateway 기동 — sessions.patch 와 재시작 (TC-RPC-05)", () => {
  it("RPC-05 label·tags 는 Gateway 를 다시 띄워도 남고 usage·lastRunId·createdAt 은 패치 전과 같다", async () => {
    const first = await boot();
    let second: Awaited<ReturnType<typeof startGateway>> | undefined;
    const derived = (frame: Frame): Frame => ({ usage: frame["usage"], lastRunId: frame["lastRunId"], createdAt: frame["createdAt"] });
    try {
      const client1 = await connectClient(first.port);
      let sessionKey: string;
      let original: Frame;
      try {
        const attached = (await client1.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
        sessionKey = String(attached["sessionKey"]);
        original = ((await client1.request("sessions.get", { sessionKey }))["payload"] as Frame)["session"] as Frame;
        const patched = await client1.request("sessions.patch", { sessionKey, label: "TC 세션", tags: ["tc"] });
        expect(failureOf(patched), "sessions.patch").toBeUndefined();
        const after = ((await client1.request("sessions.get", { sessionKey }))["payload"] as Frame)["session"] as Frame;
        expect(after).toMatchObject({ label: "TC 세션", tags: ["tc"] });
        expect(derived(after)).toEqual(derived(original));
      } finally {
        client1.close();
      }

      await first.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await first.running.dispose();
      // Same data dir and port: the environment `boot` stubbed is still in force inside this test.
      second = await startGateway({
        exit: (code: number): void => void first.exits.push(code),
        logSink: new RecordingLogSink(),
        stderr: () => undefined,
      });
      const client2 = await connectClient(first.port);
      try {
        const restarted = ((await client2.request("sessions.get", { sessionKey }))["payload"] as Frame)["session"] as Frame;
        expect(restarted).toMatchObject({ label: "TC 세션", tags: ["tc"] });
        expect(derived(restarted)).toEqual(derived(original));
        const listed = (await client2.request("sessions.list"))["payload"] as { sessions: Frame[] };
        expect(listed.sessions.find((session) => session["key"] === sessionKey)).toMatchObject({ label: "TC 세션", tags: ["tc"] });
      } finally {
        client2.close();
      }
    } finally {
      if (second) {
        await second.shutdown({ reason: "signal", signal: "SIGTERM" });
        await second.dispose();
      } else {
        await first.running.shutdown({ reason: "signal", signal: "SIGTERM" }).catch(() => undefined);
        await first.running.dispose().catch(() => undefined);
      }
      first.cleanup();
    }
  });
});

describe("Gateway 기동 — 관리 RPC 성공 응답의 칸", () => {
  it("run 2회 뒤 status·usage.get·sessions.list·models.list·agents.list 응답에 클라이언트가 읽는 칸이 있다", async () => {
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" });
    const client = await connectClient(app.port);
    try {
      const attached = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
      const sessionKey = String(attached["sessionKey"]);
      for (const message of ["하나", "둘"]) {
        const sent = await client.request("chat.send", { sessionKey, message });
        expect(failureOf(sent), "chat.send").toBeUndefined();
        // chat.send answers when the run starts; wait until the run completed, so tokens are counted, before the next one.
        const runs = message === "하나" ? 1 : 2;
        await vi.waitFor(async () => {
          const listed = (await client.request("sessions.list"))["payload"] as { sessions: Frame[] };
          const usage = listed.sessions.find((session) => session["key"] === sessionKey)?.["usage"] as Frame | undefined;
          expect(usage?.["completedRuns"]).toBe(runs);
        }, { timeout: 10_000, interval: 25 });
      }
      const call = async (method: string): Promise<Frame> => {
        const response = await client.request(method);
        expect(failureOf(response), method).toBeUndefined();
        return response["payload"] as Frame;
      };

      // status: `uptime` (seconds) and `activeSessions` are numbers.
      const status = await call("status");
      expect(typeof status["uptime"], "status.uptime").toBe("number");
      expect(typeof status["activeSessions"], "status.activeSessions").toBe("number");

      // usage.get: rows are `aggregates[]` with `model` (or `key`) and token totals.
      const usage = await call("usage.get");
      const aggregates = usage["aggregates"] as Frame[];
      expect(aggregates.length, "usage.get aggregates (two runs)").toBeGreaterThan(0);
      const row = aggregates[0]!;
      expect(typeof (row["model"] ?? row["key"]), "aggregates[].model|key").toBe("string");
      expect(typeof row["totalInputTokens"], "aggregates[].totalInputTokens").toBe("number");
      expect(typeof row["totalOutputTokens"], "aggregates[].totalOutputTokens").toBe("number");
      expect(row["totalInputTokens"] as number).toBeGreaterThan(0);

      // sessions.list: the session under `key`, with `usage.totalRuns` / `usage.toolCalls` (not toolCallCount).
      const sessions = (await call("sessions.list"))["sessions"] as Frame[];
      const mine = sessions.find((session) => session["key"] === sessionKey);
      expect(mine, "sessions.list has the session under `key`").toBeDefined();
      const sessionUsage = mine!["usage"] as Frame;
      expect(sessionUsage["totalRuns"], "usage.totalRuns").toBe(2);
      expect(typeof sessionUsage["toolCalls"], "usage.toolCalls").toBe("number");

      // models.list: `profiles` (or `models`) with `profileId` (or `id`) and `model`.
      const models = await call("models.list");
      const profiles = (models["profiles"] ?? models["models"]) as Frame[];
      expect(profiles.length, "models.list profiles").toBeGreaterThan(0);
      expect(typeof (profiles[0]!["profileId"] ?? profiles[0]!["id"]), "profiles[].profileId|id").toBe("string");
      expect(typeof profiles[0]!["model"], "profiles[].model").toBe("string");

      // agents.list: `agents[]` with `id`, optional `identity.name` and `model`.
      const created = await client.request("agents.create", { agentId: "dash-agent", identity: { name: "대시" } });
      expect(failureOf(created), "agents.create").toBeUndefined();
      const agents = (await call("agents.list"))["agents"] as Frame[];
      expect(agents.find((agent) => agent["id"] === "dash-agent")).toMatchObject({ identity: { name: "대시" } });

      expect(outbound.every((url) => url.startsWith(ANTHROPIC_HOST))).toBe(true);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("Gateway 기동 — 모델 프로필 상태 쓰기 실패 (T-1582)", () => {
  it("PSW-40 실제 조립 Gateway 의 status 가 모델 프로필 상태 쓰기 실패를 매번 새로 읽어 싣는다", async () => {
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" });
    const client = await connectClient(app.port);
    try {
      const attached = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
      const sessionKey = String(attached["sessionKey"]);
      const before = parseGatewayStatus((await client.request("status"))["payload"]);
      expect(before).toBeDefined();
      expect("profileStoreWriteErrors" in (before ?? {})).toBe(false);

      // A folder where the profile state file should be: the run's success record cannot reach the disk.
      const profilesFile = dataLayout(app.dataDir).profilesFile;
      fs.rmSync(profilesFile, { recursive: true, force: true });
      fs.mkdirSync(profilesFile, { recursive: true });
      expect(failureOf(await client.request("chat.send", { sessionKey, message: "하나" })), "chat.send").toBeUndefined();

      await vi.waitFor(async () => {
        const after = parseGatewayStatus((await client.request("status"))["payload"]);
        expect(after?.profileStoreWriteErrors).toBeGreaterThanOrEqual(1);
      }, { timeout: 10_000, interval: 25 });
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});
