/** status RPC 가 시스템 작업 상태를 싣는다 (T-174 D3, §5 C-17). */
import { describe, expect, it } from "vitest";
import { buildHealthHandlers } from "../../../../src/adapters/gateway/handlers/health-handlers.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";
import { parseGatewayStatus, type SystemJobStatus } from "../../../../src/contracts/gateway/payloads.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const line: SystemJobStatus = { job: "distill", projectId: "stocks", running: false, consecutiveFailures: 0, nextRunAt: "2026-10-26T19:00:00.000Z" };

describe("health-handlers — status 의 systemJobs", () => {
  const logger = new InMemoryStructuredLogger();

  it("C-17 주입하면 systemJobs 가 붙고 기존 필드는 그대로, 와이어를 건너도 파서를 통과한다", async () => {
    const handlers = buildHealthHandlers({
      sessionStore: new InMemorySessionStore(),
      logger,
      getKeepAliveReasons: () => [],
      getSystemJobs: () => [line],
    });
    const result = (await handlers["status"]!(undefined)) as Record<string, unknown>;
    // Keys that cross the wire (an undefined defaultModel drops out of JSON).
    expect(Object.keys(JSON.parse(JSON.stringify(result)) as object).sort()).toEqual(["activeSessions", "keepAlive", "ok", "pid", "systemJobs", "uptime"]);
    expect(parseGatewayStatus(JSON.parse(JSON.stringify(result)))?.systemJobs).toEqual([line]);
  });

  it("주입하지 않으면 systemJobs 키가 없다", async () => {
    const handlers = buildHealthHandlers({ sessionStore: new InMemorySessionStore(), logger });
    const result = (await handlers["status"]!(undefined)) as Record<string, unknown>;
    expect("systemJobs" in result).toBe(false);
  });
});
