import { vi, type Mock } from "vitest";
import type { StructuredLogger } from "../../src/platform/observability/structured-logger.js";

/**
 * 테스트용 StructuredLogger 목.
 *
 * 반환 타입이 `StructuredLogger`만이면 호출부에서 `logger.warn.mock.calls` 같은
 * 단언을 쓸 수 없어 각 테스트가 로컬 사본을 만들게 된다(실제로 그렇게 됐었다).
 * 교차 타입으로 mock 표면을 함께 노출해 사본 없이도 단언이 가능하게 한다.
 */
export type MockLogger = StructuredLogger & {
  info: Mock;
  warn: Mock;
  error: Mock;
  debug: Mock;
  log: Mock;
  child: Mock;
};

export function makeLogger(): MockLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as MockLogger;
}
