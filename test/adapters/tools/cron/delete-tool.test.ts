// T-554 C17 — cron_delete 와 cron_update 가 "없는 id" 에 같은 상수 문구로 답한다.
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import { SCHEDULE_NOT_FOUND, scheduleNotFound } from "../../../../src/adapters/tools/cron/not-found.js";
import type { CronRegistrar, CronRegistrationEntry } from "../../../../src/contracts/cron/registrar.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const KEY = "project:p1:cli:main";
const OTHER = "project:p1:tg:77";

const entry = (over: Partial<CronRegistrationEntry> = {}): CronRegistrationEntry => ({
  id: "cron:news",
  name: "뉴스 수집",
  sessionKey: KEY,
  prompt: "경제 기사를 모아 요약해줘",
  schedule: { kind: "cron", expr: "0 9 * * *" },
  nextRunAtMs: Date.parse("2026-10-17T00:00:00Z"),
  origin: { channelType: "cli", sessionKey: KEY },
  ...over,
});

function setup(entries: CronRegistrationEntry[], removeResult: ReturnType<CronRegistrar["removeJob"]> = { ok: true }) {
  const logger = new InMemoryStructuredLogger();
  const removeJob = vi.fn<CronRegistrar["removeJob"]>(() => removeResult);
  const updateJob = vi.fn(() => ({ ok: false as const, reason: "not-found" as const }));
  const registrar: CronRegistrar = {
    addJob: vi.fn(() => ({ ok: true }) as const),
    updateJob,
    holdOneShot: () => () => {},
    removeJob,
    listJobs: (key?: string) => (key === undefined ? [...entries] : entries.filter((j) => j.sessionKey === key)),
  };
  const registry = createCronToolRegistry({
    locale: "ko",
    registrar,
    getSessionKey: () => KEY,
    getOrigin: () => ({ channelType: "cli", sessionKey: KEY }),
    now: () => new Date("2026-10-16T12:00:00Z"),
    timeZone: "Asia/Seoul",
    logger,
  });
  const run = async (name: string, input: Record<string, unknown>) =>
    String(await registry.executeTool(name, input, SIGNAL));
  const fail = async (name: string, input: Record<string, unknown>): Promise<string> => {
    try {
      await registry.executeTool(name, input, SIGNAL);
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("expected throw");
  };
  const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
  return { run, fail, removeJob, events };
}

describe("cron_delete — 없는 id (T-554 C17)", () => {
  it("T16 없는 id 는 상수 문구로 답하고 removeJob 을 부르지 않는다", async () => {
    const t = setup([]);
    const out = await t.fail("cron_delete", { id: "cron:x" });
    expect(out).toBe(scheduleNotFound("cron:x"));
    expect(out).toBe(`${SCHEDULE_NOT_FOUND}: cron:x`);
    expect(t.removeJob).not.toHaveBeenCalled();
  });

  it("T16 다른 세션의 잡(보이지 않는 id)도 같은 문구 — out_of_scope 로그 1회", async () => {
    const t = setup([entry({ id: "cron:x", sessionKey: OTHER })]);
    expect(await t.fail("cron_delete", { id: "cron:x" })).toBe(scheduleNotFound("cron:x"));
    expect(t.events("cron.tool.delete_out_of_scope")).toHaveLength(1);
  });

  it("T16 보이는 잡인데 지우는 사이 사라짐(removeJob false)도 같은 문구 — delete_missing 로그 1회", async () => {
    const t = setup([entry({ id: "cron:x" })], { ok: false, reason: "not-found" });
    expect(await t.fail("cron_delete", { id: "cron:x" })).toBe(scheduleNotFound("cron:x"));
    expect(t.events("cron.tool.delete_missing")).toHaveLength(1);
  });

  it("T16 cron_update 의 없는 id 결과와 글자까지 같다", async () => {
    const t = setup([]);
    const deleted = await t.fail("cron_delete", { id: "cron:x" });
    const updated = await t.fail("cron_update", { id: "cron:x", name: "새 이름" });
    expect(updated).toBe(deleted);
    expect(updated).toBe(scheduleNotFound("cron:x"));
  });
});
