/**
 * E2E #8 — CLI REPL Gateway Protocol
 *
 * Tests the RPC methods and event streams the CLI REPL (WsReplClient) uses:
 * chat.send streaming events and a models.list round-trip (model.set / chat.abort are
 * covered by the handler unit tests).
 * Uses InMemoryGatewayClient which speaks the same protocol as WsReplClient.
 */

import { describe, it, expect } from "vitest";
import { createSpongeApp , type CreateSpongeAppOptions } from "../helpers/create-app.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import type { ModelProfileEntry } from "../../src/contracts/gateway/payloads.js";

const SESSION = "project:main:cli";

const MODEL_PROFILES: ModelProfileEntry[] = [
  { profileId: "claude-sonnet", model: "claude-sonnet-5", provider: "anthropic" , isDefault: true },
  { profileId: "gpt-4o", model: "gpt-4o", provider: "openai" , isDefault: false },
];

function makeApp(
  executor: CreateSpongeAppOptions["attemptExecutor"] = async () => ({ assistantText: "pong" }),
) {
  return createSpongeApp({
    attemptExecutor: executor,
    gatewayOptions: { modelProfiles: MODEL_PROFILES },
  });
}

// Helpers to collect streaming events from the gateway outbox.
async function collectEvents(
  app: ReturnType<typeof makeApp>,
  eventName: string,
  waitMs = 200,
): Promise<Array<Record<string, unknown>>> {
  await new Promise((r) => setTimeout(r, waitMs));
  return app.client.takeEvents(eventName) as Array<Record<string, unknown>>;
}

function streamNames(events: Array<Record<string, unknown>>): string[] {
  return events.map((e) => (e["payload"] as Record<string, unknown>)?.["stream"] as string).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("E2E: CLI REPL 게이트웨이 프로토콜", () => {
  describe("chat.send — 스트리밍 이벤트 전달", () => {
    it("run.started → chunk → run.completed 순서로 이벤트 발생", async () => {
      const app = makeApp(async (input) => {
        input.onChunk?.("hello");
        return { assistantText: "hello" };
      });
      await app.client.connect();
      await app.client.request("chat.send", { sessionKey: SESSION, message: "ping" }, { expectFinal: true });

      const events = await collectEvents(app, "agent");
      const streams = streamNames(events);

      expect(streams).toContain("run.started");
      expect(streams).toContain("chunk");
      expect(streams).toContain("run.completed");
    });

    it("chunk 이벤트에 델타 텍스트 포함", async () => {
      const app = makeApp(async (input) => {
        input.onChunk?.("delta-text");
        return { assistantText: "delta-text" };
      });
      await app.client.connect();
      await app.client.request("chat.send", { sessionKey: SESSION, message: "hi" }, { expectFinal: true });

      const events = await collectEvents(app, "agent");
      const chunkEvent = events.find(
        (e) => (e["payload"] as Record<string, unknown>)?.["stream"] === "chunk",
      );
      const data = (chunkEvent?.["payload"] as Record<string, unknown>)?.["data"] as Record<string, unknown>;
      expect(data?.["delta"]).toBe("delta-text");
    });

    it("R1-3 같은 프로젝트의 두 번째 창에는 스트리밍·최종 답이 가지 않는다", async () => {
      const app = makeApp(async (input) => {
        input.onChunk?.("only-for-window-1");
        return { assistantText: "only-for-window-1" };
      });
      await app.client.connect();
      const second = app.gateway.openConnection();
      second.connected = true;
      second.attachSession(normalizeStoreSessionKey("project:main:cli:second"));
      second.drainOutbox();

      const final = await app.client.request("chat.send", { sessionKey: SESSION, message: "ping" }, { expectFinal: true });
      const streams = streamNames(await collectEvents(app, "agent"));

      expect(final).toMatchObject({ status: "ok" });
      expect(streams).toEqual(expect.arrayContaining(["run.started", "chunk", "run.completed"]));
      expect(second.drainOutbox()).toEqual([]);
    });

    it("동일 세션의 두 번째 chat.send는 직렬화됨 (순서대로 완료)", async () => {
      const order: string[] = [];
      const app = makeApp(async (input) => {
        order.push(input.turn);
        return { assistantText: `echo:${input.turn}` };
      });
      await app.client.connect();
      await app.client.request("chat.send", { sessionKey: SESSION, message: "first" }, { expectFinal: true });
      await app.client.request("chat.send", { sessionKey: SESSION, message: "second" }, { expectFinal: true });

      expect(order).toEqual(["first", "second"]);
    });
  });

  describe("models.list", () => {
    it("설정된 모델 프로파일 배열 반환", async () => {
      const app = makeApp();
      await app.client.connect();
      const result = await app.client.request("models.list") as Record<string, unknown>;
      const models = result["models"] as ModelProfileEntry[];

      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBe(2);
      expect(models[0]!.profileId).toBe("claude-sonnet");
      expect(models[1]!.profileId).toBe("gpt-4o");
    });
  });
});
