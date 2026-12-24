// cron_create 의 watch — 공용 구역 기준 상대경로만, 반복 예약에만 붙는다.
import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import type {
  CronRegistrar,
  CronRegistrationEntry,
} from "../../../../src/contracts/cron/registrar.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const FIXED_NOW = new Date("2026-10-16T12:00:00Z");

function makeRegistrar() {
  const addJob = vi.fn<CronRegistrar["addJob"]>(() => ({ ok: true }));
  const registrar: CronRegistrar = {
    addJob,
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: vi.fn(() => ({ ok: true }) as const),
    listJobs: vi.fn<(sessionKey?: string) => CronRegistrationEntry[]>(() => []),
  };
  return { registrar, addJob };
}

const create = (registrar: CronRegistrar, input: Record<string, unknown>) =>
  createCronToolRegistry({
    locale: "ko",
    registrar,
    getSessionKey: () => "project:news:cli:main",
    now: () => FIXED_NOW,
  }).executeTool("cron_create", input, SIGNAL);

/** Failures are thrown; returns the message of the rejection. */
async function failureOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected throw");
}

describe("cron_create — watch", () => {
  it.each([
    ["/etc", "절대경로"],
    ["../x", "공용 구역 밖"],
    ["a/../../x", "정규화하면 밖"],
  ])("PM-18 W7 %s (%s) 는 ❌ 이고 잡을 만들지 않는다", async (watchPath) => {
    const { registrar, addJob } = makeRegistrar();
    const out = await failureOf(create(registrar, { when: "0 9 * * *", prompt: "요약", watch: [watchPath] }));
    expect(out).toContain("❌");
    expect(addJob).not.toHaveBeenCalled();
  });

  it("PM-18 W7 빈 문자열 경로는 입력 검증에서 거부되고 잡을 만들지 않는다", async () => {
    const { registrar, addJob } = makeRegistrar();
    await expect(create(registrar, { when: "0 9 * * *", prompt: "요약", watch: [""] })).rejects.toThrow();
    expect(addJob).not.toHaveBeenCalled();
  });

  it("PM-18 W7 공용 구역 안 상대경로는 등록되고 정규화된 값이 실린다", async () => {
    const { registrar, addJob } = makeRegistrar();
    const out = await create(registrar, { when: "0 9 * * *", prompt: "요약", watch: ["daily/out"] });
    expect(String(out)).toContain("✅");
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob.mock.calls[0]![0].watch).toEqual(["daily/out"]);
  });

  it("X12 1회 예약(recurring:false, datetime)에 watch 를 붙이면 ❌ 이고 잡을 만들지 않는다", async () => {
    const { registrar, addJob } = makeRegistrar();
    const once = await failureOf(create(registrar, { when: "0 9 * * *", recurring: false, prompt: "요약", watch: ["daily/out"] }));
    const at = await failureOf(create(registrar, { when: "2026-10-20T09:00:00Z", prompt: "요약", watch: ["daily/out"] }));
    expect(once).toContain("❌");
    expect(at).toContain("❌");
    expect(addJob).not.toHaveBeenCalled();
  });

  it("X12 정규화 뒤 중복은 하나로 저장한다", async () => {
    const { registrar, addJob } = makeRegistrar();
    await create(registrar, { when: "0 9 * * *", prompt: "요약", watch: ["a", "a/"] });
    expect(addJob.mock.calls[0]![0].watch).toEqual(["a"]);
  });

  it("watch 를 주지 않으면 등록 입력에 watch 가 없다(기존 동작)", async () => {
    const { registrar, addJob } = makeRegistrar();
    await create(registrar, { when: "0 9 * * *", prompt: "요약" });
    expect("watch" in addJob.mock.calls[0]![0]).toBe(false);
  });
});
