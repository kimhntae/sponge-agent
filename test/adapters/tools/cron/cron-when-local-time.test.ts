// T-2288 — `cron_create` 의 `when` 설명이 말하는 "시각을 읽는 법"을 코드가 지키는가.
// 예시 시각은 설명에서 뽑아 실제 함수에 넣는다 — 설명과 코드가 어긋나면 여기서 드러난다.
// 합격선: run 20261225_cron-when-local-time design §5 W1–W7.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { toCronRegistrationSchedule } from "../../../../src/adapters/tools/cron/schedule.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { nextRunAfter } from "../../../../src/app/cron/schedule.js";
import { CronCreateInputSchema } from "../../../../src/contracts/cron/cron-tool.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";

const NOW = new Date("2026-09-06T12:00:00Z");
const now = () => NOW;
const KEY = "project:p1:cli:main";
const SIGNAL = new AbortController().signal;

const description = CronCreateInputSchema.properties.when.description ?? "";
const datetimes = description.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?/g) ?? [];
const [plain = "", withOffset = ""] = datetimes;
const cronExample = /'(\d+ \d+ \* \* \*)'/.exec(description)?.[1] ?? "";

/** 프로세스의 시간대를 바꾼다. `afterEach` 가 되돌린다(이 파일은 워커를 다른 파일과 같이 쓴다). */
const inZone = (tz: string) => vi.stubEnv("TZ", tz);
afterEach(() => {
  vi.unstubAllEnvs();
});

function atOf(when: string, recurring?: boolean): string {
  const result = toCronRegistrationSchedule(when, recurring, now);
  if (!result.ok || result.schedule.kind !== "at") throw new Error(`not a one-shot: ${JSON.stringify(result)}`);
  return result.schedule.at;
}

function setup() {
  const job: CronRegistrationEntry = {
    id: "cron:a",
    name: "알림",
    sessionKey: KEY,
    prompt: "알려줘",
    schedule: { kind: "at", at: "2026-09-08T00:00:00.000Z" },
    nextRunAtMs: Date.parse("2026-09-08T00:00:00.000Z"),
    origin: { channelType: "cli", sessionKey: KEY },
  };
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const updateJob = vi.fn<CronRegistrar["updateJob"]>((_id, patch) => ({
    ok: true,
    entry: { ...job, ...(patch.schedule ? { schedule: patch.schedule } : {}) },
  }));
  const registrar: CronRegistrar = {
    addJob,
    updateJob,
    holdOneShot: () => () => {},
    removeJob: () => ({ ok: true }),
    listJobs: () => [job],
  };
  const registry = new CompositeToolRegistry(
    createCronTools({ locale: "ko", registrar, getSessionKey: () => KEY, now, timeZone: "Asia/Seoul" }),
  );
  return { registry, addJob, updateJob };
}

describe("cron_create when — 설명이 말하는 읽는 법 (T-2288)", () => {
  it("W1 예시 시각은 둘 — 첫째는 시간대 표시가 없고 둘째는 UTC 차이가 붙는다", () => {
    expect(datetimes).toEqual(["2026-09-07T09:00:00", "2026-09-07T09:00:00-04:00"]);
    expect(cronExample).toBe("0 9 * * *");
  });

  it.each([
    ["Asia/Seoul", "2026-09-07T00:00:00.000Z"],
    ["America/New_York", "2026-09-07T13:00:00.000Z"],
  ])("W2 표시 없는 시각은 현지 시각이다 (%s)", (tz, at) => {
    inZone(tz);
    expect(atOf(plain)).toBe(at);
  });

  // 뉴욕에서는 재지 않는다 — 차이를 무시해도 같은 값이 나와 통과한다.
  it.each(["Asia/Seoul", "UTC"])("W3 차이를 붙인 시각은 어디서나 그 시각이다 (%s)", (tz) => {
    inZone(tz);
    expect(atOf(withOffset)).toBe("2026-09-07T13:00:00.000Z");
  });

  it.each([
    ["Asia/Seoul", "2026-09-07T00:00:00.000Z"],
    ["America/New_York", "2026-09-06T13:00:00.000Z"],
  ])("W4·W5 cron 식은 한 번만이든 반복이든 현지 시각이다 (%s)", (tz, at) => {
    inZone(tz);
    expect(atOf(cronExample, false)).toBe(at);

    const repeating = toCronRegistrationSchedule(cronExample, undefined, now);
    if (!repeating.ok) throw new Error(repeating.error);
    expect(repeating.schedule).toEqual({ kind: "cron", expr: cronExample });
    expect(nextRunAfter({ kind: "cron", expr: cronExample }, NOW.getTime())).toBe(Date.parse(at));
  });

  it("W6 cron_create 가 표시 없는 시각을 현지 시각으로 등록한다", async () => {
    inZone("Asia/Seoul");
    const { registry, addJob } = setup();
    await registry.executeTool("cron_create", { when: plain, prompt: "스트레칭하라고 알려줘" }, SIGNAL);
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob.mock.calls[0]![0]).toMatchObject({ schedule: { kind: "at", at: "2026-09-07T00:00:00.000Z" } });
  });

  it("W7 cron_update 의 when 도 같은 시각으로 읽는다", async () => {
    inZone("Asia/Seoul");
    const { registry, updateJob } = setup();
    await registry.executeTool("cron_update", { id: "cron:a", when: plain }, SIGNAL);
    expect(updateJob).toHaveBeenCalledTimes(1);
    expect(updateJob.mock.calls[0]![1].schedule).toEqual({ kind: "at", at: "2026-09-07T00:00:00.000Z" });
  });
});
