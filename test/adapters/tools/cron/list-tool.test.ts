import { describe, expect, it, vi } from "vitest";
import { createCronTools } from "../../../../src/adapters/tools/cron/index.js";
import type {
  CronRegistrar,
  CronRegistrationEntry,
  CronRegistrationInput,
} from "../../../../src/contracts/cron/registrar.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import { formatModelMoment } from "../../../../src/core/time/local-clock.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";

const createCronToolRegistry = (deps: Parameters<typeof createCronTools>[0]) =>
  new CompositeToolRegistry(createCronTools(deps));

const SIGNAL = new AbortController().signal;
const KEY = "project:p1:cli:main";
const OTHER = "project:p1:tg:77";
const FOREIGN = "project:p2:cli:main";
const FIRED = Date.parse("2026-10-28T00:00:00Z");
const NEXT = Date.parse("2026-10-29T00:00:00Z");
const LIVE_OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

type Json = Record<string, unknown>;

/** A registrar backed by an array; `addJob` stores the job the way the scheduler reports it. */
function fakeRegistrar(initial: CronRegistrationEntry[]) {
  const live = [...initial];
  const registrar: CronRegistrar = {
    addJob: (job: CronRegistrationInput) => {
      live.push({
        id: job.id,
        name: job.name,
        sessionKey: job.sessionKey,
        prompt: job.message,
        schedule: job.schedule,
        ...(job.watch !== undefined ? { watch: job.watch } : {}),
        ...(job.origin !== undefined ? { origin: job.origin } : {}),
      });
      return { ok: true } as const;
    },
    updateJob: () => ({ ok: false, reason: "not-found" }) as const,
    holdOneShot: () => () => {},
    removeJob: vi.fn((id: string) => {
      const i = live.findIndex((j) => j.id === id);
      if (i < 0) return { ok: false, reason: "not-found" } as const;
      live.splice(i, 1);
      return { ok: true } as const;
    }),
    listJobs: (key?: string) => (key === undefined ? [...live] : live.filter((j) => j.sessionKey === key)),
  };
  return { registrar, live };
}

function setup(entries: CronRegistrationEntry[], trust?: SessionTrust) {
  const { registrar, live } = fakeRegistrar(entries);
  const logger = new InMemoryStructuredLogger();
  const registry = createCronToolRegistry({
    locale: "ko",
    registrar,
    getSessionKey: () => KEY,
    ...(trust ? { getTrust: () => trust } : {}),
    now: () => new Date(FIRED),
    timeZone: "Asia/Seoul",
    logger,
  });
  const call = async (name: string, input: Json) => String(await registry.executeTool(name, input, SIGNAL));
  // Failures are thrown now; `fail` returns the thrown message, `settled` returns either the result or the message.
  const fail = async (name: string, input: Json): Promise<string> => {
    try {
      await registry.executeTool(name, input, SIGNAL);
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("expected throw");
  };
  const settled = async (name: string, input: Json): Promise<string> => {
    try {
      return String(await registry.executeTool(name, input, SIGNAL));
    } catch (e) {
      return (e as Error).message;
    }
  };
  return { registry, registrar, live, logger, call, fail, settled };
}

async function list(entries: CronRegistrationEntry[], trust?: SessionTrust): Promise<{ raw: string; json: Json; jobs: Json[] }> {
  const raw = await setup(entries, trust).call("cron_list", {});
  const json = JSON.parse(raw) as Json;
  return { raw, json, jobs: json["jobs"] as Json[] };
}

const job = (extra: Partial<CronRegistrationEntry> = {}): CronRegistrationEntry => ({
  id: "cron:news",
  name: "뉴스 수집",
  sessionKey: KEY,
  prompt: "네이버 뉴스에서 경제 기사 세 개를 모아 요약해서 보내줘.\n링크도 같이 붙여.",
  schedule: { kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" },
  nextRunAtMs: NEXT,
  ...extra,
});

describe("cron_list 의 마지막 실행 (T-229 → T-307 JSON 칸)", () => {
  it("T-229 LR-T1 completed 는 끝난 방식과 첫 줄을 그대로 — success·ok·✅ 없음", async () => {
    const { raw, jobs } = await list([
      job({ lastRun: { firedAtMs: FIRED, outcome: "completed", firstLine: "수집 실패: URLError" }, lastSubmission: "ok" }),
    ]);
    expect(jobs[0]!["lastRun"]).toEqual({
      at: formatModelMoment(FIRED, "Asia/Seoul"),
      ended: "completed",
      firstLine: "수집 실패: URLError",
    });
    expect(raw).not.toMatch(/success|\bok\b|✅/i);
  });

  it("T-229 LR-T2 failed 도 그대로 적는다", async () => {
    const { raw, jobs } = await list([job({ lastRun: { firedAtMs: FIRED, outcome: "failed", firstLine: "provider down" } })]);
    expect(jobs[0]!["lastRun"]).toMatchObject({ ended: "failed", firstLine: "provider down" });
    expect(raw).not.toMatch(/success|\bok\b|✅/i);
  });

  it("T-229 LR-T3 aborted 이고 첫 줄이 없으면 firstLine 키가 없다", async () => {
    const { jobs } = await list([job({ lastRun: { firedAtMs: FIRED, outcome: "aborted" } })]);
    expect(jobs[0]!["lastRun"]).toEqual({ at: formatModelMoment(FIRED, "Asia/Seoul"), ended: "aborted" });
  });

  it("T-1220 IR-T1·T2 started 기록은 ended: interrupted 로 — started 라는 말은 나오지 않는다", async () => {
    const { raw, jobs } = await list([job({ lastRun: { firedAtMs: FIRED, outcome: "started" } })]);
    expect(jobs[0]!["lastRun"]).toEqual({ at: formatModelMoment(FIRED, "Asia/Seoul"), ended: "interrupted" });
    expect(raw).not.toContain("started");
  });

  it("T-1549 T1 배달을 잃은 실행은 ended: undelivered 로 — completed 로 적지 않는다", async () => {
    const { raw, jobs } = await list([job({ lastRun: { firedAtMs: FIRED, outcome: "undelivered", firstLine: "요약" } })]);
    expect(jobs[0]!["lastRun"]).toEqual({
      at: formatModelMoment(FIRED, "Asia/Seoul"),
      ended: "undelivered",
      firstLine: "요약",
    });
    expect(raw).not.toMatch(/completed|success|✅/i);
  });

  it("T-229 LR-T4 마지막 제출이 ok 면 lastSubmission 키가 없다", async () => {
    const { jobs } = await list([job({ lastRun: { firedAtMs: FIRED, outcome: "completed" }, lastSubmission: "ok" })]);
    expect(jobs[0]).not.toHaveProperty("lastSubmission");
  });

  it("T-229 LR-T5 skipped·error·unchanged 제출은 lastRun 과 다른 칸으로", async () => {
    for (const status of ["skipped", "error", "unchanged"] as const) {
      const { jobs } = await list([job({ lastRun: { firedAtMs: FIRED, outcome: "completed", firstLine: "x" }, lastSubmission: status })]);
      expect(jobs[0]!["lastSubmission"]).toBe(status);
      expect(jobs[0]!["lastRun"]).toMatchObject({ ended: "completed", firstLine: "x" });
    }
  });

  it("T-229 LR-T6 기록이 없으면 lastRun·lastSubmission 키가 없다", async () => {
    const { jobs } = await list([job()]);
    expect(jobs[0]).not.toHaveProperty("lastRun");
    expect(jobs[0]).not.toHaveProperty("lastSubmission");
    expect(jobs[0]).toMatchObject({ id: "cron:news", name: "뉴스 수집", nextRun: formatModelMoment(NEXT, "Asia/Seoul") });
  });

  it("T-229 LR-E6 lastRun 시각은 다음 실행과 같은 형식, 예약의 tz 를 따른다", async () => {
    const { jobs } = await list([job({ tz: "America/New_York", lastRun: { firedAtMs: FIRED, outcome: "completed" } })]);
    expect(jobs[0]!["lastRun"]).toMatchObject({ at: formatModelMoment(FIRED, "America/New_York") });
  });
});

describe("cron_list 의 이름 — 저장된 그대로 (T-1731)", () => {
  it("cron-name-prefix-verbatim 옛 cron: 접두사가 든 이름도 그대로 나열한다", async () => {
    const { jobs } = await list([job({ name: "cron: 아침 뉴스" })]);
    expect(jobs[0]!["name"]).toBe("cron: 아침 뉴스");
  });

  it("T-264 L2 설정 잡 이름·새 이름은 그대로", async () => {
    const { jobs } = await list([job({ id: "daily", name: "daily" }), job({ id: "cron:lunch", name: "점심 알림" })]);
    expect(jobs.map((j) => [j["id"], j["name"]])).toEqual([
      ["daily", "daily"],
      ["cron:lunch", "점심 알림"],
    ]);
  });
});

const LIST_KEYS = ["id", "name", "project", "mine", "createdIn", "deletable", "reason", "schedule", "nextRun", "lastRun", "lastSubmission"];
const REQUIRED_KEYS = ["id", "name", "project", "mine", "createdIn", "deletable", "schedule", "nextRun"];

describe("T-307 cron_list 목록 — JSON 칸", () => {
  it("T-307 L1 칸 이름을 고정한다 — 목록에는 prompt·watch·origin 이 없다", async () => {
    const { raw, json, jobs } = await list([job({ watch: ["daily/out"], origin: { channelType: "cli", sessionKey: KEY } })]);
    expect(raw).not.toContain("\n");
    expect(Object.keys(json).sort()).toEqual(["jobs", "project", "scope"]);
    const keys = Object.keys(jobs[0]!);
    for (const k of keys) expect(LIST_KEYS).toContain(k);
    for (const k of REQUIRED_KEYS) expect(keys).toContain(k);
    for (const k of ["prompt", "watch", "origin"]) expect(keys).not.toContain(k);
  });

  it("T-307 L2 빈 목록도 범위를 밝힌다", async () => {
    expect((await list([], LIVE_OWNER)).json).toEqual({ scope: "project", project: "p1", jobs: [] });
    const narrow = await list([], THIRD);
    expect(narrow.json).toEqual({ scope: "session", project: "p1", jobs: [] });
    expect(narrow.raw).not.toContain("No jobs are scheduled");
  });

  it("T-307 L3 mine 은 예약의 프로젝트가 호출자 프로젝트와 같은지 — 다른 프로젝트로 귀속된 자기 잡은 false", async () => {
    // A job made in this session but delivered to another project's conversation belongs to that project.
    const foreignOrigin = job({ id: "cron:far", origin: { channelType: "telegram", sessionKey: FOREIGN } });
    const { jobs } = await list([job(), foreignOrigin]);
    expect(jobs.find((j) => j["id"] === "cron:news")).toMatchObject({ mine: true, project: "p1" });
    expect(jobs.find((j) => j["id"] === "cron:far")).toMatchObject({ mine: false, project: "p2" });
  });

  it("T-307 L4 createdIn — 자기 세션은 this-session, 다른 세션은 키의 rest", async () => {
    const { raw, jobs } = await list([job(), job({ id: "cron:tg", sessionKey: OTHER })], LIVE_OWNER);
    expect(jobs.map((j) => [j["id"], j["createdIn"]])).toEqual([
      ["cron:news", "this-session"],
      ["cron:tg", "tg:77"],
    ]);
    expect(raw).not.toContain("project:p1:");
  });

  it("T-307 L5 설정 파일 잡은 deletable:false · reason:config, 일반 잡은 reason 키가 없다", async () => {
    const { jobs } = await list([job({ id: "cfg", fromConfig: true }), job()]);
    expect(jobs[0]).toMatchObject({ deletable: false, reason: "config" });
    expect(jobs[1]).toMatchObject({ deletable: true });
    expect(jobs[1]).not.toHaveProperty("reason");
  });

  it("T-307 L6 schedule — cron(tz 있음·없음)·at·every", async () => {
    const { jobs } = await list([
      job({ id: "c1", tz: "America/New_York", schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" } }),
      job({ id: "c2", schedule: { kind: "cron", expr: "0 9 * * *" } }),
      job({ id: "a1", schedule: { kind: "at", at: "2026-11-03T00:00:00.000Z" } }),
      job({ id: "e1", schedule: { kind: "every", everyMs: 3_600_000 } }),
    ]);
    expect(jobs.map((j) => j["schedule"])).toEqual([
      { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" },
      { kind: "cron", expr: "0 9 * * *", tz: "Asia/Seoul" },
      { kind: "at", at: "2026-11-03T00:00:00.000Z" },
      { kind: "every", everyMs: 3_600_000 },
    ]);
  });

  it("T-307 L7 nextRun — 모델 대면 시각 형식, 모르면 null", async () => {
    const { jobs } = await list([job(), job({ id: "x", nextRunAtMs: undefined })]);
    expect(jobs[0]!["nextRun"]).toBe(formatModelMoment(NEXT, "Asia/Seoul"));
    expect(jobs[1]!["nextRun"]).toBeNull();
  });
});

describe("T-307 cron_list 상세 — id", () => {
  const full = job({
    watch: ["daily/out"],
    origin: { channelType: "cli", sessionKey: KEY },
    timeoutSeconds: 300,
    model: "claude-sonnet-5-5",
  });

  it("T-307 DT1 목록 칸 + prompt 전문·recurring·watch·origin·timeoutSeconds·model", async () => {
    const { call } = setup([full]);
    const listed = (JSON.parse(await call("cron_list", {})) as { jobs: Json[] }).jobs[0]!;
    const detail = JSON.parse(await call("cron_list", { id: full.id })) as Json;
    expect(detail).toMatchObject(listed);
    expect(detail).toMatchObject({
      prompt: full.prompt,
      recurring: true,
      watch: ["daily/out"],
      origin: "this-session",
      timeoutSeconds: 300,
      model: "claude-sonnet-5-5",
    });
  });

  it("T-307 DT2 없는 선택 칸은 생략, origin 이 없으면 null", async () => {
    const { call } = setup([job()]);
    const detail = JSON.parse(await call("cron_list", { id: "cron:news" })) as Json;
    for (const k of ["watch", "model", "timeoutSeconds"]) expect(detail).not.toHaveProperty(k);
    expect(detail["origin"]).toBeNull();
  });

  it("T-307 DT3 recurring — cron·every 는 true, at 은 false", async () => {
    const { call } = setup([
      job({ id: "c" }),
      job({ id: "e", schedule: { kind: "every", everyMs: 60_000 } }),
      job({ id: "a", schedule: { kind: "at", at: "2026-11-03T00:00:00.000Z" } }),
    ]);
    const rec = async (id: string) => (JSON.parse(await call("cron_list", { id })) as Json)["recurring"];
    expect([await rec("c"), await rec("e"), await rec("a")]).toEqual([true, true, false]);
  });

  it("T-307 DT4 origin 은 createdIn 과 같은 이름 규칙", async () => {
    const { call } = setup([job({ id: "o", sessionKey: OTHER, origin: { channelType: "telegram", sessionKey: OTHER } })], LIVE_OWNER);
    const detail = JSON.parse(await call("cron_list", { id: "o" })) as Json;
    expect(detail).toMatchObject({ createdIn: "tg:77", origin: "tg:77" });
  });

  it("T-307 DT5 상세의 prompt·schedule.expr·watch 를 cron_create 에 그대로 넣으면 같은 예약이 생긴다", async () => {
    const { call, live } = setup([full]);
    const detail = JSON.parse(await call("cron_list", { id: full.id })) as Json & { schedule: { expr: string } };
    const created = await call("cron_create", {
      when: detail.schedule.expr,
      prompt: detail["prompt"],
      watch: detail["watch"],
    });
    expect(created).toContain("✅");
    const copy = live.find((j) => j.id !== full.id)!;
    const again = JSON.parse(await call("cron_list", { id: copy.id })) as Json & { schedule: { expr: string } };
    expect(again["prompt"]).toBe(full.prompt);
    expect(again.schedule.expr).toBe("0 9 * * *");
    expect(again["watch"]).toEqual(["daily/out"]);
    expect(again["recurring"]).toBe(true);
  });

  it("T-307 DT6 보이지 않는 id 는 없는 id 와 같은 답 — 그 잡의 이름·세션·프로젝트가 나오지 않는다", async () => {
    const otherSession = job({ id: "cron:other", name: "남의 예약", sessionKey: OTHER });
    const otherProject = job({ id: "cron:far", name: "먼 예약", sessionKey: FOREIGN });
    const answers = [
      await setup([otherSession], THIRD).fail("cron_list", { id: "cron:other" }),
      await setup([otherSession], undefined).fail("cron_list", { id: "cron:other" }),
      await setup([otherProject], LIVE_OWNER).fail("cron_list", { id: "cron:far" }),
      await setup([], LIVE_OWNER).fail("cron_list", { id: "cron:none" }),
    ];
    const ids = ["cron:other", "cron:other", "cron:far", "cron:none"];
    const shapes = answers.map((a, i) => a.replace(JSON.stringify(ids[i]), "<id>"));
    expect(new Set(shapes).size).toBe(1);
    expect(answers[3]).toBe(JSON.stringify({ error: "not-found", id: "cron:none" }));
    for (const a of answers) {
      expect(a).not.toMatch(/남의 예약|먼 예약|tg:77|p2/);
    }
  });

  it("T-307 DT7 찾지 못한 상세는 cron.tool.list_not_found 를 한 번 남긴다", async () => {
    const { fail, logger } = setup([job({ id: "cron:other", sessionKey: OTHER })], THIRD);
    await fail("cron_list", { id: "cron:other" });
    const events = logger.snapshot().filter((e) => e.event === "cron.tool.list_not_found");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: "cron:other", sessionKey: KEY });
  });

  it("T-307 DT8 상세로 열 수 있는 범위 = 목록에 보이는 범위", async () => {
    const entries = [job(), job({ id: "b", sessionKey: OTHER }), job({ id: "c", sessionKey: FOREIGN }), job({ id: "cfg", fromConfig: true })];
    for (const trust of [LIVE_OWNER, THIRD, undefined]) {
      const { call, settled } = setup(entries, trust);
      const shown = new Set((JSON.parse(await call("cron_list", {})) as { jobs: Json[] }).jobs.map((j) => j["id"]));
      for (const e of entries) {
        const detail = JSON.parse(await settled("cron_list", { id: e.id })) as Json;
        expect(detail["error"] === "not-found").toBe(!shown.has(e.id));
      }
    }
  });
});

describe("T-307 X1 목록의 deletable 과 cron_delete 결과가 같다", () => {
  it("T-307 X1 자기·다른 세션·설정 파일·다른 프로젝트 잡 — 신뢰 수준마다", async () => {
    const entries = [
      job({ id: "own" }),
      job({ id: "other", sessionKey: OTHER }),
      job({ id: "own-cfg", fromConfig: true }),
      job({ id: "other-cfg", sessionKey: OTHER, fromConfig: true }),
      job({ id: "far", sessionKey: FOREIGN }),
    ];
    for (const trust of [LIVE_OWNER, THIRD, undefined]) {
      const listed = (JSON.parse(await setup(entries, trust).call("cron_list", {})) as { jobs: Json[] }).jobs;
      const shown = new Map(listed.map((j) => [j["id"], j["deletable"]]));
      for (const e of entries) {
        // A fresh registry per deletion, so one deletion does not change the next.
        const out = await setup(entries, trust).settled("cron_delete", { id: e.id });
        if (!shown.has(e.id)) {
          expect(out).toBe(`❌ No schedule with that id was found: ${e.id}`);
        } else {
          expect(out.startsWith("✅")).toBe(shown.get(e.id) === true);
        }
      }
    }
  });
});
