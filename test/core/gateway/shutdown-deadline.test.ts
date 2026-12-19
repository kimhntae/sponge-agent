import { describe, expect, it } from "vitest";
import { SHUTDOWN_DEADLINE_MS } from "../../../src/core/gateway/shutdown-deadline.js";
import * as gatewayCore from "../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { GATEWAY_STOP_MARGIN_MS, GATEWAY_STOP_TIMEOUT_MS } from "../../../src/entrypoints/sponge/commands/gateway.js";

describe("Gateway 종료 시한 (T-1536)", () => {
  it("SD-1 Gateway 종료 시한은 5초다", () => {
    expect(SHUTDOWN_DEADLINE_MS).toBe(5_000);
  });

  it("SD-2 CLI 가 기다리는 시한은 종료 시한에 여유 2초를 더한 7초다", () => {
    expect(GATEWAY_STOP_MARGIN_MS).toBe(2_000);
    expect(GATEWAY_STOP_TIMEOUT_MS).toBe(SHUTDOWN_DEADLINE_MS + GATEWAY_STOP_MARGIN_MS);
    expect(GATEWAY_STOP_TIMEOUT_MS).toBe(7_000);
  });

  it("SD-3 조립 조각은 종료 시한을 다시 내보내지 않는다", () => {
    expect("SHUTDOWN_DEADLINE_MS" in gatewayCore).toBe(false);
  });
});
