import { describe, expect, it } from "vitest";
import { createRegistrationNotice } from "../../../src/entrypoints/gateway/keep-alive.js";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import { createCronTools } from "../../../src/adapters/tools/cron/index.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

/** 사용자 화면에 가는 문구(한국어 설정) — 옮기기 전과 같은 글자다. */
const SESSION_MODE_CRON_NOTICE =
  "이 예약은 Gateway가 떠 있는 동안만 실행됩니다. 컴퓨터를 재시작하면 sponge chat을 다시 열 때까지 멈춥니다 — 항상 실행하려면 sponge gateway install.";
/** 도구 결과에 붙어 모델이 읽는 문구 — 언어 설정과 무관하게 영어다. */
const FOR_MODEL = gatewayText("en").sessionModeCronNotice;

const notice = (serviceManaged: boolean, jobsAfterRegistration: number) =>
  createRegistrationNotice({ locale: "ko", serviceManaged, userCronJobs: () => jobsAfterRegistration })();

describe("세션 모드 예약 안내 판단 (D6)", () => {
  it("V-70 세션 모드에서 예약이 0 → 1건이 되면 안내 문구를 돌려준다", () => {
    expect(notice(false, 1)?.forUser).toBe(
      "이 예약은 Gateway가 떠 있는 동안만 실행됩니다. 컴퓨터를 재시작하면 sponge chat을 다시 열 때까지 멈춥니다 — 항상 실행하려면 sponge gateway install.",
    );
    expect(SESSION_MODE_CRON_NOTICE).toBe(notice(false, 1)?.forUser);
    // N-23 — 같은 사실을 모델에게는 영어로 준다. 둘 다 비어 있지 않다.
    expect(notice(false, 1)).toEqual({ forModel: FOR_MODEL, forUser: SESSION_MODE_CRON_NOTICE });
    expect(FOR_MODEL).not.toMatch(/[가-힣]/);
    expect(FOR_MODEL).toContain("sponge gateway install");
  });

  it("V-71·V-74 이미 예약이 있었으면(1 → 2건, 설정 파일 예약 포함) 안내하지 않는다", () => {
    expect(notice(false, 2)).toBeUndefined();
    expect(notice(false, 5)).toBeUndefined();
  });

  it("V-72 상시 모드에서는 안내하지 않는다", () => {
    expect(notice(true, 1)).toBeUndefined();
  });

  it("V-73 등록이 실패해 건수가 0이면 안내하지 않는다", () => {
    expect(notice(false, 0)).toBeUndefined();
  });
});

describe("세션 모드 예약 안내 — 실제 스케줄러와 도구로 조립 (V-75~V-77)", () => {

  function assemble(serviceManaged: boolean) {
    const scheduler = new CronScheduler({ locale: "ko", pipeline: { submit: () => undefined } as never, logger: new InMemoryStructuredLogger() });
    scheduler.start([]);
    const userNotices: Array<[string, string]> = [];
    const registry = createCronToolRegistry({
      locale: "ko",
      registrar: {
        addJob: (job) => scheduler.addJob({ ...job, enabled: true }),
        listJobs: (sessionKey) => scheduler.listJobs(sessionKey),
        updateJob: () => ({ ok: false, reason: "not-found" }) as const,
        holdOneShot: () => () => {},
        removeJob: (id) => scheduler.removeJob(id),
      },
      getSessionKey: () => "project:daily:cli:main",
      now: () => new Date(2026, 9, 8, 12, 0),
      getNotice: () => (kind, message) => userNotices.push([kind, message]),
      registrationNotice: createRegistrationNotice({ locale: "ko", serviceManaged, userCronJobs: () => scheduler.jobCounts.user }),
    });
    const create = () =>
      registry.executeTool("cron_create", { when: "0 9 * * *", prompt: "아침 브리핑" }, new AbortController().signal) as Promise<string>;
    return { scheduler, create, userNotices };
  }

  it("V-77 N-23 첫 예약은 도구 결과와 사용자 알림 양쪽에 간다 — 도구 결과에는 영어, 화면에는 설정한 언어", async () => {
    const app = assemble(false);
    const out = await app.create();
    expect(out.endsWith(`\nℹ️ ${FOR_MODEL}`)).toBe(true);
    expect(out).not.toContain(SESSION_MODE_CRON_NOTICE);
    expect(app.userNotices).toEqual([["cron_session_mode", SESSION_MODE_CRON_NOTICE]]);
    app.scheduler.stop();
  });

  it("V-71 두 번째 예약에는 안내가 없다", async () => {
    const app = assemble(false);
    await app.create();
    app.userNotices.length = 0;
    expect(await app.create()).not.toContain(FOR_MODEL);
    expect(app.userNotices).toEqual([]);
    app.scheduler.stop();
  });

  it("V-75 예약을 지워 0건이 된 뒤 다시 만들면 안내가 다시 나온다", async () => {
    const app = assemble(false);
    await app.create();
    for (const job of app.scheduler.listJobs()) app.scheduler.removeJob(job.id);
    expect(await app.create()).toContain(FOR_MODEL);
    app.scheduler.stop();
  });

  it("V-72 상시 모드에서는 첫 예약에도 안내가 없다", async () => {
    const app = assemble(true);
    expect(await app.create()).not.toContain(FOR_MODEL);
    expect(app.userNotices).toEqual([]);
    app.scheduler.stop();
  });
});
