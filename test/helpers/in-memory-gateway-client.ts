/**
 * Test-only gateway client: speaks the CLI's protocol over an in-process connection and reads
 * frames with `drainOutbox()`. Production never uses it, so it lives with the test helpers.
 */
import { buildError } from "../../src/contracts/gateway/frames.js";
import { buildConnectParams } from "../../src/contracts/gateway/client-hello.js";
import type { InMemoryWsGateway } from "../../src/adapters/gateway/in-memory-ws-gateway.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type ClientInfo = {
  id: string;
  version: string;
  platform: string;
  mode: string;
};

export type RequestOptions = {
  timeoutMs?: number;
  expectFinal?: boolean;
};

export class InMemoryGatewayClient {
  readonly gateway: InMemoryWsGateway;
  private readonly connection: ReturnType<InMemoryWsGateway["openConnection"]>;
  private readonly client: ClientInfo;
  private connected: boolean;
  private nextId: number;
  private readonly inbox: unknown[];
  private hello: unknown;
  private readonly nowMs: () => number;

  constructor(
    gateway: InMemoryWsGateway,
    options: {
      connection?: ReturnType<InMemoryWsGateway["openConnection"]>;
      client?: ClientInfo;
      /** Clock for the response deadline; tests inject one to cross the deadline without waiting. */
      nowMs?: () => number;
    } = {},
  ) {
    this.gateway = gateway;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.connection = options.connection ?? gateway.openConnection();
    this.client = options.client ?? { ...buildConnectParams({ id: "sponge-cli", mode: "cli" }).client };
    this.connected = false;
    this.nextId = 1;
    this.inbox = [];
    this.hello = null;
  }

  async connect(overrides: Record<string, unknown> = {}): Promise<unknown> {
    if (this.connected) {
      return this.hello;
    }

    this.inbox.push(...this.connection.drainOutbox());
    const response = await this.sendFrameAndWaitForResponse({
      type: "req",
      id: this.makeRequestId("connect"),
      method: "connect",
      params: {
        ...buildConnectParams(this.client),
        client: {
          ...this.client,
          ...(overrides["client"] as object | undefined),
        },
        ...overrides,
      },
    });

    this.connected = true;
    this.hello = (response as Record<string, unknown>)["payload"];
    return this.hello;
  }

  async request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    if (!this.connected) {
      await this.connect();
    }
    const response = await this.sendFrameAndWaitForResponse(
      {
        type: "req",
        id: this.makeRequestId(method),
        method,
        params,
      },
      options,
    );
    return (response as Record<string, unknown>)["payload"];
  }

  takeEvents(eventName?: string): unknown[] {
    const drained: unknown[] = [];
    const kept: unknown[] = [];
    for (const frame of this.inbox.splice(0)) {
      const f = frame as Record<string, unknown>;
      if (f["type"] === "event" && (!eventName || f["event"] === eventName)) {
        drained.push(frame);
      } else {
        kept.push(frame);
      }
    }
    this.inbox.push(...kept);
    return drained;
  }

  private async sendFrameAndWaitForResponse(
    frame: { type: string; id: string; method: string; params?: unknown },
    options: RequestOptions = {},
  ): Promise<unknown> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const expectFinal = options.expectFinal === true;
    this.connection.receive(frame);
    const deadline = this.nowMs() + timeoutMs;
    let acceptedResponse: unknown = null;
    while (this.nowMs() <= deadline) {
      const frames = this.connection.drainOutbox();
      for (const candidate of frames) {
        const c = candidate as Record<string, unknown>;
        if (c["type"] === "res" && c["id"] === frame.id) {
          if (!c["ok"]) {
            const error = (c["error"] as Record<string, unknown>) ?? buildError("UNAVAILABLE", "request failed");
            throw Object.assign(new Error(error["message"] as string), {
              code: error["code"],
              details: error,
            });
          }
          const payload = c["payload"] as Record<string, unknown> | null;
          if (expectFinal && payload?.["status"] === "accepted") {
            acceptedResponse = candidate;
            continue;
          }
          return candidate;
        }
        this.inbox.push(candidate);
      }
      await delay(0);
    }
    if (acceptedResponse) {
      return acceptedResponse;
    }
    throw new Error(`Timed out waiting for response to ${frame.method}`);
  }

  private makeRequestId(prefix: string): string {
    const id = `${prefix}-${this.nextId}`;
    this.nextId += 1;
    return id;
  }
}
