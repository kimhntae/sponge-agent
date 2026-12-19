import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { CronDeliveryTargetSchema } from "../../../src/contracts/cron/delivery.js";
import {
  parsePersistedCronJobsEntries,
  validatePersistedCronJobs,
  PERSISTED_CRON_VERSION,
  persistedCronJobsFormat,
} from "../../../src/contracts/cron/persisted.js";

const baseJob = {
  id: "cron:j1",
  name: "브리핑",
  schedule: { kind: "cron" as const, expr: "0 9 * * *" },
  message: "MSG",
};

describe("PersistedCronJobs — 판 2 만 읽는다 (T-1731)", () => {
  it("cron-v1-not-migrated version 1 파일은 두 읽기 모두 거부한다", () => {
    const raw = { version: 1, jobs: [{ ...baseJob, sessionKey: "project:daily:main" }] };
    expect(validatePersistedCronJobs(raw).ok).toBe(false);
    expect(parsePersistedCronJobsEntries(raw).ok).toBe(false);
  });

  it("T2.5: v2 파일이 스키마를 통과한다 (저장 왕복)", () => {
    const raw = {
      version: PERSISTED_CRON_VERSION,
      jobs: [
        {
          ...baseJob,
          sessionKey: "project:daily:cron:j1",
          origin: { channelType: "cli", sessionKey: "project:daily:main" },
        },
      ],
    };
    const parsed = validatePersistedCronJobs(raw);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.file.jobs[0]?.origin?.channelType).toBe("cli");
  });

  it("P-1 잡에 스키마에 없는 키가 있으면 파일 전체를 거부한다 (닫힌 스키마)", () => {
    const raw = {
      version: PERSISTED_CRON_VERSION,
      jobs: [
        {
          ...baseJob,
          sessionKey: "project:news:cli:main",
          origin: { channelType: "cli", sessionKey: "project:news:cli:main" },
          bogus: 1,
        },
      ],
    };
    expect(validatePersistedCronJobs(raw).ok).toBe(false);
  });

  it("T2.6: 알 수 없는 채널 타입은 거부한다 (경계 검증)", () => {
    const raw = {
      version: 2,
      jobs: [
        {
          ...baseJob,
          sessionKey: "project:daily:cron:j1",
          origin: { channelType: "carrier-pigeon", sessionKey: "x" },
        },
      ],
    };
    expect(validatePersistedCronJobs(raw).ok).toBe(false);
  });
});

describe("parsePersistedCronJobsEntries — 항목 단위 읽기 (T-1235)", () => {
  const good = { ...baseJob, sessionKey: "project:daily:cli:main" };
  const good2 = { ...good, id: "cron:j3" };
  const bad = { ...good, id: "cron:j2", futureField: 1 };
  const ORIGIN = { channelType: "cli", sessionKey: "project:daily:cli:main" };

  it("T-1235 P-ENT-1 세 항목 중 가운데가 틀리면 둘은 순서대로 jobs, 하나는 index·이유·원문과 함께 rejected", () => {
    const parsed = parsePersistedCronJobsEntries({ version: 2, jobs: [good, bad, good2] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.jobs).toEqual([good, good2]);
    expect(parsed.rejected).toHaveLength(1);
    expect(parsed.rejected[0]!.index).toBe(1);
    expect(parsed.rejected[0]!.reason.length).toBeGreaterThan(0);
    expect(parsed.rejected[0]!.raw).toEqual(bad);
  });

  it("T-1235 P-ENT-2 거부 항목의 origin 은 그 칸이 유효할 때만 실린다", () => {
    const parsed = parsePersistedCronJobsEntries({
      version: 2,
      jobs: [
        { ...bad, origin: ORIGIN },
        { ...bad, origin: { channelType: "fax", sessionKey: "x" } },
        bad,
      ],
    });
    expect(parsed.ok && parsed.rejected.map((r) => r.origin)).toEqual([ORIGIN, undefined, undefined]);
  });

  it("T-1235 P-ENT-3 정상 v2 파일은 rejected 없이 엄격 검증과 같은 jobs", () => {
    const raw = { version: 2, jobs: [good, good2] };
    const strict = validatePersistedCronJobs(raw);
    expect(parsePersistedCronJobsEntries(raw)).toEqual({ ok: true, version: 2, jobs: strict.ok ? strict.file.jobs : null, rejected: [] });
  });

  it("T-1235 P-ENT-4 겉 칸이 더해진 파일은 둘 다 거부한다", () => {
    const raw = { version: 2, jobs: [good], extra: 1 };
    expect(parsePersistedCronJobsEntries(raw).ok).toBe(false);
    expect(validatePersistedCronJobs(raw).ok).toBe(false);
  });

  it("T-1235 P-ENT-5 모르는 version·version 없음은 거부한다", () => {
    expect(parsePersistedCronJobsEntries({ version: 3, jobs: [good] }).ok).toBe(false);
    expect(parsePersistedCronJobsEntries({ jobs: [good] }).ok).toBe(false);
  });

  it("T-1235 P-ENT-6 jobs 가 배열이 아니거나 최상위가 객체가 아니면 거부한다", () => {
    for (const raw of [{ version: 2, jobs: {} }, { version: 2, jobs: "x" }, { version: 2 }, [], null]) {
      const parsed = parsePersistedCronJobsEntries(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.reason.length).toBeGreaterThan(0);
    }
  });

  it("T-1235 P-ENT-7 객체가 아닌 항목은 index 와 함께 rejected, 나머지는 jobs", () => {
    const parsed = parsePersistedCronJobsEntries({ version: 2, jobs: [null, good, 42] });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.jobs).toEqual([good]);
    expect(parsed.rejected.map((r) => [r.index, r.raw])).toEqual([
      [0, null],
      [2, 42],
    ]);
  });

  it("T-1235 P-ENT-8 항목 하나만 틀린 파일을 엄격 검증은 여전히 거부한다", () => {
    expect(validatePersistedCronJobs({ version: 2, jobs: [good, bad] }).ok).toBe(false);
  });
});

describe("저장된 ws 전달 대상 (T-1533 → T-1731)", () => {
  const wsJob = (id: string) => ({
    ...baseJob,
    id,
    sessionKey: `project:daily:cron:${id}`,
    origin: { channelType: "ws", sessionKey: "project:daily:cli:main" },
  });

  it("ws-not-cli origin 이 ws 인 잡은 cli 로 읽히지 않고 rejected — 원문 그대로, 엄격 검증은 파일을 거부한다", () => {
    const file = { version: PERSISTED_CRON_VERSION, jobs: [wsJob("cron:a")] };
    const parsed = parsePersistedCronJobsEntries(file);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.jobs).toEqual([]);
    expect(parsed.rejected[0]?.raw).toEqual(wsJob("cron:a"));
    expect(parsed.rejected[0]?.origin).toBeUndefined();
    expect(validatePersistedCronJobs(file).ok).toBe(false);
  });

  it("C5 스키마는 ws 를 받지 않는다 — 새로 쓰는 값은 telegram·cli 뿐", () => {
    expect(Value.Check(CronDeliveryTargetSchema, { channelType: "ws", sessionKey: "k" })).toBe(false);
    expect(Value.Check(CronDeliveryTargetSchema, { channelType: "cli", sessionKey: "k" })).toBe(true);
    expect(Value.Check(CronDeliveryTargetSchema, { channelType: "telegram", sessionKey: "k" })).toBe(true);
  });

  it("C5b 파일 버전은 그대로 2 — 옛 빌드도 새 파일을 읽는다", () => {
    expect(PERSISTED_CRON_VERSION).toBe(2);
  });
});

describe("persistedCronJobsFormat — 더 새 빌드가 쓴 cron.json (T-1542)", () => {
  const jobA = { ...baseJob, id: "cron:a", sessionKey: "project:daily:main" };
  const jobB = { ...baseJob, id: "cron:b", sessionKey: "project:daily:main", futureField: 1 };
  const jobC = { id: "cron:c", futureField: 1 };

  it("T-1635 P-1635-1 정상 A 는 jobs, 모르는 칸뿐인 B 와 깨진 C 는 rejected — 파일은 newer 가 아니다", () => {
    // T-1635(2026-11-27 사용자): 모르는 칸뿐인 job 도 T-1627 규칙으로 — 원문을 파일에 남기고 안 돌리며 나머지는 저장한다.
    // 이전 기대(T-1542): B 는 newer(`/jobs/1/futureField`)로 보기 밖, 파일 전체 읽기 전용.
    const read = persistedCronJobsFormat.parse({ version: 2, jobs: [jobA, jobB, jobC] });
    if (!read.ok) throw new Error("expected ok");
    expect(read.value.jobs.map((j) => j.id)).toEqual(["cron:a"]);
    expect(read.value.rejected.map((r) => r.index)).toEqual([1, 2]);
    expect(read.value.rejected[0]?.raw).toEqual(jobB);
  });

  it("T-1635 P-1635-2 봉투가 맞으면 지금 파서와 같다 — 모르는 칸 job 이 있어도", () => {
    const raw = { version: 2, jobs: [jobA, jobB, jobC] };
    expect(persistedCronJobsFormat.parse(raw)).toEqual({ ok: true, value: parsePersistedCronJobsEntries(raw) });
  });

  it("T-1635 P-1635-3 최상위 모르는 칸만 newer 경로 — 모르는 칸 job 은 보기의 rejected", () => {
    const read = persistedCronJobsFormat.parse({ version: 2, jobs: [jobA, jobB], futureTop: 1 });
    if (read.ok || !("newer" in read)) throw new Error("expected newer");
    expect(read.newer).toEqual({ kind: "fields", paths: ["/futureTop"] });
    expect(read.known?.jobs.map((j) => j.id)).toEqual(["cron:a"]);
    expect(read.known?.rejected.map((r) => r.index)).toEqual([1]);
  });

  it("T-1542 봉투 판이 아는 판보다 높으면 파일 전체가 newer — 보기 없음", () => {
    const read = persistedCronJobsFormat.parse({ version: PERSISTED_CRON_VERSION + 1, jobs: [jobA] });
    expect(!read.ok && "newer" in read ? read.newer : undefined).toEqual({
      kind: "version",
      found: PERSISTED_CRON_VERSION + 1,
      known: PERSISTED_CRON_VERSION,
    });
    expect(!read.ok && "newer" in read ? read.known : "x").toBeUndefined();
  });

  it("T-1542 최상위 모르는 칸은 그 칸만 빼고 job 을 다 읽는다", () => {
    const read = persistedCronJobsFormat.parse({ version: 2, jobs: [jobA], futureField: true });
    expect(!read.ok && "newer" in read ? read.known?.jobs.map((j) => j.id) : undefined).toEqual(["cron:a"]);
  });

  it("T-1542 모르는 칸이 없으면 지금 파서와 같다", () => {
    const raw = { version: 2, jobs: [jobA, jobC] };
    const read = persistedCronJobsFormat.parse(raw);
    expect(read).toEqual({ ok: true, value: parsePersistedCronJobsEntries(raw) });
  });
});
