import { describe, expect, it } from "vitest";
import { ContextWindowRegistry } from "../../../src/platform/models/context-window-registry.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

describe("ContextWindowRegistry", () => {
  it("학습한 값을 모델별로 돌려준다", () => {
    const r = new ContextWindowRegistry();
    r.learn("cc-sonnet", 1_000_000);
    expect(r.get("cc-sonnet")).toBe(1_000_000);
    expect(r.get("cc-opus")).toBeUndefined();
  });

  it("비정상 값은 무시한다", () => {
    const r = new ContextWindowRegistry();
    r.learn("cc-sonnet", 0);
    r.learn("cc-sonnet", Number.NaN);
    r.learn("cc-sonnet", -5);
    expect(r.get("cc-sonnet")).toBeUndefined();
  });

  it("값이 바뀔 때만 로그를 남기고 최신 값으로 갱신한다", () => {
    const logger = new InMemoryStructuredLogger();
    const r = new ContextWindowRegistry(logger);
    r.learn("cc-sonnet", 200_000);
    r.learn("cc-sonnet", 200_000);
    r.learn("cc-sonnet", 1_000_000);
    expect(r.get("cc-sonnet")).toBe(1_000_000);
    expect(logger.snapshot().filter((e) => e.event === "models.context-window.learned")).toHaveLength(2);
  });
});
