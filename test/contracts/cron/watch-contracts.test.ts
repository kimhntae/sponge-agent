// 예약 watch 가 지나가는 계약 네 곳 — 도구 입력, 설정 잡, 영속 잡, 커서 파일.
import { describe, expect, it } from "vitest";
import { parseCronCreateInput } from "../../../src/contracts/cron/cron-tool.js";
import { parseCronJobConfig } from "../../../src/contracts/cron/config.js";
import { validatePersistedCronJobs } from "../../../src/contracts/cron/persisted.js";
import { parseWatchCursorFile } from "../../../src/contracts/cron/watch-cursor.js";

const BAD_WATCH: unknown[] = ["a", [], [""], [1], null];

describe("cron_create 입력 — watch", () => {
  it("watch 없는 기존 입력 세 형태는 그대로 통과한다", () => {
    expect(parseCronCreateInput({ when: "0 9 * * *", prompt: "p" }).ok).toBe(true);
    expect(parseCronCreateInput({ when: "0 9 * * *", prompt: "p", recurring: true }).ok).toBe(true);
    expect(parseCronCreateInput({ when: "0 9 * * *", prompt: "p", recurring: false }).ok).toBe(true);
  });

  it("모르는 필드는 여전히 거부한다", () => {
    expect(parseCronCreateInput({ when: "0 9 * * *", prompt: "p", watchPath: ["a"] }).ok).toBe(false);
  });

  it("watch 문자열 배열은 통과한다", () => {
    const parsed = parseCronCreateInput({ when: "0 9 * * *", prompt: "p", watch: ["daily/out"] });
    expect(parsed.ok && parsed.value.watch).toEqual(["daily/out"]);
  });

  it.each(BAD_WATCH)("형식이 틀린 watch %j 는 거부한다", (watch) => {
    expect(parseCronCreateInput({ when: "0 9 * * *", prompt: "p", watch }).ok).toBe(false);
  });
});

describe("설정 잡(cron.jobs[]) — watch", () => {
  const base = { id: "j", schedule: { kind: "cron", expr: "0 9 * * *" }, message: "m" };

  it("watch 없는 잡과 있는 잡 모두 통과하고 값을 보존한다", () => {
    expect(parseCronJobConfig(base).ok).toBe(true);
    const parsed = parseCronJobConfig({ ...base, watch: ["a/b"] });
    expect(parsed.ok && parsed.value.watch).toEqual(["a/b"]);
  });

  it.each(BAD_WATCH)("형식이 틀린 watch %j 는 거부한다", (watch) => {
    expect(parseCronJobConfig({ ...base, watch }).ok).toBe(false);
  });
});

describe("영속 잡 파일 — watch (버전 2 유지)", () => {
  const job = {
    id: "cron:1",
    name: "n",
    schedule: { kind: "cron", expr: "0 9 * * *" },
    message: "m",
    sessionKey: "project:daily:cli:main",
  };

  it("watch 없는 v2 파일은 그대로 읽힌다", () => {
    expect(validatePersistedCronJobs({ version: 2, jobs: [job] }).ok).toBe(true);
  });

  it("watch 가 있는 v2 파일은 값을 보존한다", () => {
    const parsed = validatePersistedCronJobs({ version: 2, jobs: [{ ...job, watch: ["daily/out"] }] });
    expect(parsed.ok && parsed.file.jobs[0]?.watch).toEqual(["daily/out"]);
  });

  it("watch 타입이 틀리면 파일 전체를 거부한다(기존 격리 규칙)", () => {
    expect(validatePersistedCronJobs({ version: 2, jobs: [{ ...job, watch: "daily/out" }] }).ok).toBe(false);
  });

  it("W8 잡 파일 스키마는 커서 같은 런타임 필드를 받지 않는다", () => {
    expect(validatePersistedCronJobs({ version: 2, jobs: [{ ...job, watchCursorMs: 1 }] }).ok).toBe(false);
  });
});

describe("커서 파일 — cron-watch.json", () => {
  it("정상 파일만 통과한다", () => {
    expect(parseWatchCursorFile({ version: 1, cursors: { "cron:1": 123 } }).ok).toBe(true);
    expect(parseWatchCursorFile({ version: 1, cursors: {} }).ok).toBe(true);
  });

  it.each([
    [{ version: 2, cursors: {} }, "버전이 다름"],
    [{ version: 1 }, "cursors 없음"],
    [{ version: 1, cursors: { j: "123" } }, "값이 문자열"],
    [{ version: 1, cursors: { j: Number.NaN } }, "NaN"],
    [{ version: 1, cursors: { j: null } }, "null"],
    [{ version: 1, cursors: { j: -1 } }, "음수"],
    ["not json object", "객체 아님"],
  ])("W6 %j (%s) 는 거부한다", (raw: unknown, _label: string) => {
    expect(parseWatchCursorFile(raw).ok).toBe(false);
  });
});
