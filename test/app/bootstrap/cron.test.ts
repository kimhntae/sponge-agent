import { describe, expect, it, vi } from "vitest";
import { createCronRegistrar, createCronScheduler } from "../../../src/app/bootstrap/cron.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

function makeDeps() {
  const submit = vi.fn();
  const pipeline = { submit } as never;
  const logger = new InMemoryStructuredLogger();
  return { pipeline, logger };
}

describe("createCronScheduler — TypeBox validation (ISSUE-02)", () => {
  it("유효한 잡은 등록된다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({
      locale: "ko",
      config: {
        cron: {
          jobs: [
            { id: "j1", schedule: { kind: "every", everyMs: 60_000 }, message: "hi" },
          ],
        },
      },
      pipeline,
      logger,
    });
    expect(scheduler).not.toBeNull();
    expect(scheduler?.getState("j1")).toBeDefined();
    scheduler?.stop();
  });

  it("형태가 어긋난 잡은 드롭되고 경고 로그가 남는다 (조용히 드롭 금지)", () => {
    const { pipeline, logger } = makeDeps();
    const warnSpy = vi.spyOn(logger, "warn");
    const scheduler = createCronScheduler({
      locale: "ko",
      config: {
        cron: {
          jobs: [
            { id: "bad", schedule: { kind: "every", everyMs: 60_000 } /* message 없음 */ },
          ],
        },
      },
      pipeline,
      logger,
    });
    expect(scheduler?.getState("bad")).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith("cron.job.invalid", expect.anything());
    scheduler?.stop();
  });

  it("schedule.kind가 알 수 없는 값이면 드롭된다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({
      locale: "ko",
      config: {
        cron: {
          jobs: [{ id: "bad2", schedule: { kind: "unknown" }, message: "hi" }],
        },
      },
      pipeline,
      logger,
    });
    expect(scheduler?.getState("bad2")).toBeUndefined();
    scheduler?.stop();
  });
});

describe("createCronScheduler — atMissedPolicy 검증", () => {
  it("유효값(notify)은 그대로 적용된다", () => {
    const { pipeline, logger } = makeDeps();
    const warnSpy = vi.spyOn(logger, "warn");
    const scheduler = createCronScheduler({
      locale: "ko",
      config: { cron: { atMissedPolicy: "notify" } },
      pipeline,
      logger,
    });
    expect(warnSpy).not.toHaveBeenCalledWith("cron.atMissedPolicy.invalid", expect.anything());
    scheduler?.stop();
  });

  it("미설정 시 경고 없이 기본값(run)으로 동작한다", () => {
    const { pipeline, logger } = makeDeps();
    const warnSpy = vi.spyOn(logger, "warn");
    const scheduler = createCronScheduler({ locale: "ko", config: {}, pipeline, logger });
    expect(warnSpy).not.toHaveBeenCalledWith("cron.atMissedPolicy.invalid", expect.anything());
    scheduler?.stop();
  });

  it("오타 값은 경고 로그를 남기고 기본값(run)으로 폴백한다 (조용한 폴백 금지)", () => {
    const { pipeline, logger } = makeDeps();
    const warnSpy = vi.spyOn(logger, "warn");
    const scheduler = createCronScheduler({
      locale: "ko",
      config: { cron: { atMissedPolicy: "notfy" } },
      pipeline,
      logger,
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "cron.atMissedPolicy.invalid",
      expect.objectContaining({ value: "notfy" }),
    );
    scheduler?.stop();
  });
});

describe("createCronScheduler — 발화 빈도 경고 (config는 거부하지 않는다)", () => {
  it("최소 주기보다 잦은 config 잡은 경고를 남기되 그대로 등록된다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({
      locale: "ko",
      config: {
        cron: {
          jobs: [
            { id: "fast", schedule: { kind: "cron", expr: "* * * * *" }, message: "hi" },
            { id: "fast-every", schedule: { kind: "every", everyMs: 1_000 }, message: "hi" },
          ],
        },
      },
      pipeline,
      logger,
    });

    // owner가 직접 쓴 설정은 무르게 하지 않는다 — 등록은 된다.
    expect(scheduler?.getState("fast")).toBeDefined();
    expect(scheduler?.getState("fast-every")).toBeDefined();
    const warned = logger.snapshot().filter((e) => e.event === "cron.job.too_frequent");
    expect(warned.map((e) => e["jobId"]).sort()).toEqual(["fast", "fast-every"]);
    scheduler?.stop();
  });

  it("최소 주기 이상이면 경고하지 않는다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({
      locale: "ko",
      config: { cron: { jobs: [{ id: "ok", schedule: { kind: "cron", expr: "0 9 * * *" }, message: "hi" }] } },
      pipeline,
      logger,
    });
    expect(logger.snapshot().filter((e) => e.event === "cron.job.too_frequent")).toHaveLength(0);
    scheduler?.stop();
  });
});

describe("createCronRegistrar — updateJob 연결 (T-308 B1)", () => {
  it("T-308 B1 registrar.updateJob 이 스케줄러에 닿아 listJobs 에 반영된다", () => {
    const { pipeline, logger } = makeDeps();
    const scheduler = createCronScheduler({ locale: "ko", config: {}, pipeline, logger });
    const registrar = createCronRegistrar(scheduler!);
    expect(
      registrar.addJob({
        id: "cron:b1",
        name: "원래 이름",
        schedule: { kind: "cron", expr: "0 9 * * *" },
        message: "OLD",
        sessionKey: "project:news:cli:main",
      }),
    ).toEqual({ ok: true });

    const result = registrar.updateJob("cron:b1", { message: "NEW", name: "새 이름", schedule: { kind: "cron", expr: "0 18 * * *" } });
    expect(result.ok).toBe(true);
    const listed = registrar.listJobs().filter((j) => j.id === "cron:b1");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ prompt: "NEW", name: "새 이름", schedule: { kind: "cron", expr: "0 18 * * *" } });
    if (result.ok) expect(result.entry).toEqual(listed[0]);
    expect(registrar.updateJob("cron:nope", { message: "X" })).toEqual({ ok: false, reason: "not-found" });
    scheduler?.stop();
  });
});
