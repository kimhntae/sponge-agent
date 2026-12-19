/**
 * T-155 C01·C02 — which `models.list` request carries `refreshLocal`: the connect-time one (`fetchModels(false)`,
 * no picker) never does, so connecting does not wait on a local model server; the `/model` one (`fetchModels()`) does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Sent = { id: string; method?: string; params?: Record<string, unknown> };

function connected() {
  const onModelsReceived = vi.fn();
  const client = new WsReplClient({ locale: "ko" });
  const inner = client as unknown as { callbacks: Partial<WsReplClientCallbacks>; sendFrame: (f: unknown) => unknown };
  inner.callbacks = { onModelsReceived } as unknown as Partial<WsReplClientCallbacks>;
  const sent: Sent[] = [];
  inner.sendFrame = (f) => sent.push(f as Sent);
  return { client, sent, onModelsReceived };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("WsReplClient.fetchModels — refreshLocal", () => {
  it("T-155 C01 연결 직후(fetchModels(false)) 의 models.list 프레임 params 에는 refreshLocal 키가 없다", () => {
    const { client, sent } = connected();
    client.fetchModels(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("models.list");
    expect(sent[0]!.params).toBeDefined();
    expect(Object.keys(sent[0]!.params!)).not.toContain("refreshLocal");
  });

  it("T-155 C02 /model(fetchModels()) 의 params 는 {refreshLocal:true} 이고 응답 뒤 선택창을 연다", () => {
    const { client, sent, onModelsReceived } = connected();
    client.fetchModels();
    expect(sent[0]!.method).toBe("models.list");
    expect(sent[0]!.params).toEqual({ refreshLocal: true });
    expect(onModelsReceived).not.toHaveBeenCalled();
    const models = [{ profileId: "m", provider: "ollama", model: "m", isDefault: false }];
    pendingOf(client).get(sent[0]!.id)?.({ models });
    expect(onModelsReceived).toHaveBeenCalledWith(models, true);
  });
});
