/**
 * Test factory helpers — createSpongeApp and createAgentGateway.
 *
 * Moved from src/app/ because these are test/embedded-mode factories that
 * depend on InMemoryWsGateway (a concrete adapter) and should not live in
 * the production app/ layer.
 */

import { AgentService } from "../../src/app/agent/agent-service.js";
import { SpongeAgentRuntime } from "../../src/app/agent/runtime.js";
import type { CommandLaneRegistry } from "../../src/core/concurrency/command-lane.js";
import { InMemorySessionStore } from "./in-memory-session-store.js";
import { InMemoryGatewayClient } from "./in-memory-gateway-client.js";
import { InMemoryWsGateway, type GatewayOptions } from "../../src/adapters/gateway/in-memory-ws-gateway.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";

import type { AttemptExecutor } from "../../src/contracts/execution.js";


export type CreateSpongeAppOptions = {
  logger?: InMemoryStructuredLogger;
  runtime?: SpongeAgentRuntime;
  agentService?: AgentService;
  gateway?: InMemoryWsGateway;
  client?: InMemoryGatewayClient;
  commandLanes?: CommandLaneRegistry;
  sessionStore?: InMemorySessionStore;
  attemptExecutor?: AttemptExecutor;
  runAttempt?: AttemptExecutor;
  gatewayOptions?: Partial<GatewayOptions>;
  clientOptions?: Record<string, unknown>;
};

export type SpongeApp = {
  logger: InMemoryStructuredLogger;
  runtime: SpongeAgentRuntime;
  agentService: AgentService;
  gateway: InMemoryWsGateway;
  client: InMemoryGatewayClient;
};

export function createSpongeApp(options: CreateSpongeAppOptions = {}): SpongeApp {
  const logger = options.logger ?? new InMemoryStructuredLogger();
  const runtime =
    options.runtime ??
    new SpongeAgentRuntime({
      locale: "ko",
      commandLanes: options.commandLanes,
      sessionStore: options.sessionStore ?? new InMemorySessionStore(),
      attemptExecutor: options.attemptExecutor ?? options.runAttempt,
      logger: logger.child({ component: "runtime" }),
    });
  const agentService =
    options.agentService ??
    new AgentService({
      runtime,
      logger: logger.child({ component: "agent-service" }),
    });
  const gateway =
    options.gateway ??
    new InMemoryWsGateway({
      runtime,
      agentService,
      // 테스트 앱의 화면 언어는 한국어로 고정한다 — 영어를 보는 테스트는 `gatewayOptions` 로 덮어쓴다.
      locale: "ko",
      logger: logger.child({ component: "gateway" }),
      ...options.gatewayOptions,
    });
  const client = options.client ?? new InMemoryGatewayClient(gateway);

  return {
    logger,
    runtime,
    agentService,
    gateway,
    client,
  };
}

// ---------------------------------------------------------------------------
// createAgentGateway — alias for tests that prefer this name
// ---------------------------------------------------------------------------

export type CreateAgentGatewayOptions = {
  runtime?: SpongeAgentRuntime;
  agentService?: AgentService;
  gateway?: InMemoryWsGateway;
  runAttempt?: AttemptExecutor;
  attemptExecutor?: AttemptExecutor;
  gatewayOptions?: Partial<GatewayOptions>;
  commandLanes?: unknown;
  sessionStore?: unknown;
};

export type AgentGatewayHandle = {
  gateway: InMemoryWsGateway;
  runtime: SpongeAgentRuntime;
  agentService: AgentService;
  logger: InMemoryStructuredLogger;
};

export function createAgentGateway(options: CreateAgentGatewayOptions = {}): AgentGatewayHandle {
  const app = createSpongeApp({
    runtime: options.runtime,
    agentService: options.agentService,
    gateway: options.gateway,
    runAttempt: options.runAttempt,
    attemptExecutor: options.attemptExecutor,
    gatewayOptions: options.gatewayOptions,
    commandLanes: options.commandLanes as CreateSpongeAppOptions["commandLanes"],
    sessionStore: options.sessionStore as CreateSpongeAppOptions["sessionStore"],
  });

  return {
    gateway: app.gateway,
    runtime: app.runtime,
    agentService: app.agentService,
    logger: app.logger,
  };
}
