/**
 * config.json 의 `cron` 블록 해석 — createCronScheduler 가 contracts 의 parseCronConfig 로 블록을 읽는다
 * (run 20261014_contract-types-residual-c §5 S1~S6).
 *
 * 블록이 있는데 잘못됐으면 `cron.config.invalid` 경고 한 번 + 블록 없음 취급(스케줄러 켜짐·잡 0·정책 run).
 * 블록이 없으면 경고 없이 같은 결과. `enabled: false` 만 스케줄러를 끈다.
 */
import { describe, expect, it, vi } from "vitest";
import { createCronScheduler } from "../../../src/app/bootstrap/cron.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

function makeDeps() {
  const submit = vi.fn();
  const pipeline = { submit } as never;
  const logger = new InMemoryStructuredLogger();
  return { pipeline, logger };
}

const invalidWarnings = (logger: InMemoryStructuredLogger) =>
  logger.snapshot().filter((e) => e.event === "cron.config.invalid");

describe("createCronScheduler — cron 블록 해석 (contracts parseCronConfig)", () => {
  it("S1 cron 키가 없으면 경고 없이 스케줄러가 켜진다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({ locale: "ko", config: {}, pipeline, logger });
    expect(scheduler).not.toBeNull();
    expect(invalidWarnings(logger)).toHaveLength(0);
    scheduler?.stop();
  });

  it("S2·S6 블록이 객체가 아니면 cron.config.invalid 경고가 정확히 한 번 나고(issues ≤ 3), 스케줄러는 켜진다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({ locale: "ko", config: { cron: "yes" }, pipeline, logger });
    expect(scheduler).not.toBeNull();
    const warnings = invalidWarnings(logger);
    expect(warnings).toHaveLength(1);
    const issues = warnings[0]?.["issues"];
    expect(Array.isArray(issues)).toBe(true);
    expect((issues as unknown[]).length).toBeGreaterThan(0);
    expect((issues as unknown[]).length).toBeLessThanOrEqual(3);
    scheduler?.stop();
  });

  it('S3 enabled 가 문자열 "false" 면 경고 1건, 스케줄러는 끄지 않는다', () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({ locale: "ko", config: { cron: { enabled: "false" } }, pipeline, logger });
    expect(scheduler).not.toBeNull();
    expect(invalidWarnings(logger)).toHaveLength(1);
    scheduler?.stop();
  });

  it("S4 jobs 가 배열이 아니면 블록 전체를 없음으로 보고, atMissedPolicy 오타 경고는 따로 나지 않는다", () => {
    const { pipeline, logger } = makeDeps();
    const warnSpy = vi.spyOn(logger, "warn");
    const scheduler = createCronScheduler({
      locale: "ko",
      config: { cron: { jobs: "x", atMissedPolicy: "notify" } },
      pipeline,
      logger,
    });
    expect(scheduler).not.toBeNull();
    expect(invalidWarnings(logger)).toHaveLength(1);
    expect(warnSpy).not.toHaveBeenCalledWith("cron.atMissedPolicy.invalid", expect.anything());
    scheduler?.stop();
  });

  it("S5 enabled: false 는 스케줄러를 끄고 경고는 없다 (회귀)", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({ locale: "ko", config: { cron: { enabled: false } }, pipeline, logger });
    expect(scheduler).toBeNull();
    expect(invalidWarnings(logger)).toHaveLength(0);
  });
});
