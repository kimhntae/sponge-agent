/**
 * `system_jobs_history` 도구 — 그 프로젝트 분만, 입력 없음, 깨진 이력은 같은 문장으로 던진다
 * (T-174 D7, §5 C-30·C-31·C-39·C-40, 명세 PM-06).
 */
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSystemJobsHistoryTool,
  SYSTEM_JOBS_HISTORY_TOOL_NAME,
  type SystemJobHistoryReader,
} from "../../../../src/adapters/tools/projects/system-jobs-history-tool.js";
import { declarePathsFor, isPathExemptToolName } from "../../../../src/adapters/tools/path-declarations.js";
import type { SystemJobRunLine } from "../../../../src/contracts/system-jobs/job.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { SystemJobRunHistoryStore } from "../../../../src/platform/system-jobs/run-history-store.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const TZ = "Asia/Seoul";
const at = (ms: number): string => new Date(ms).toISOString();

function line(projectId: string | undefined, startedMs: number, overrides: Partial<SystemJobRunLine> = {}): SystemJobRunLine {
  return {
    job: "distill",
    ...(projectId ? { projectId } : {}),
    trigger: "scheduled",
    startedAt: at(startedMs),
    endedAt: at(startedMs + 60_000),
    outcome: "done",
    llmCalls: 1,
    tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
    ...overrides,
  };
}

/** A failed call rejects (T-1255); its message is the sentence the model reads. */
const execFail = async (registry: CompositeToolRegistry, input: unknown = {}): Promise<string> => {
  const err: unknown = await registry.executeTool(SYSTEM_JOBS_HISTORY_TOOL_NAME, input, new AbortController().signal).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error("expected the call to reject");
  return err.message;
};

const exec = async (registry: CompositeToolRegistry, input: unknown = {}): Promise<string> =>
  String(await registry.executeTool(SYSTEM_JOBS_HISTORY_TOOL_NAME, input, new AbortController().signal));

let dataDir: string;
let store: SystemJobRunHistoryStore;

beforeEach(() => {
  dataDir = makeTempDir("sponge-system-jobs-history-tool-");
  store = new SystemJobRunHistoryStore({ dataDir });
});
afterEach(() => cleanupDir(dataDir));

describe("system_jobs_history", () => {
  it("C-30 A 세션은 A 기록만 본다 — B·전역 기록과 30일 밖 A 기록은 없다, 저장소 read 는 1회", async () => {
    store.append("a", line("a", NOW - DAY, { summary: "A-최근" }));
    store.append("a", line("a", NOW - 31 * DAY, { summary: "A-오래됨" }));
    store.append("b", line("b", NOW - DAY, { summary: "B-비밀요약" }));
    store.append(undefined, line(undefined, NOW - DAY, { job: "retention", summary: "전역요약" }));
    const read = vi.spyOn(store, "read");
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history: store, getSessionKey: () => "project:a:cli:main", timeZone: TZ, now: () => NOW })]);
    const out = await exec(tool);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![0]).toBe("a");
    expect(out).toContain("A-최근");
    for (const absent of ["A-오래됨", "B-비밀요약", "전역요약", "retention"]) expect(out).not.toContain(absent);
    expect(out).toContain("Last 7 days: 1 run(s) — 1 done, 0 nothing to do, 0 failed; 1 LLM call(s), 12 tokens");
    expect(out).toContain("Last 30 days: 1 run(s)");
  });

  it("최근 목록은 최대 10건·최신순", async () => {
    for (let i = 11; i >= 0; i -= 1) store.append("a", line("a", NOW - (i + 1) * 3_600_000, { summary: `run-${String(i).padStart(2, "0")}` }));
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history: store, getSessionKey: () => "project:a:cli:main", timeZone: TZ, now: () => NOW })]);
    const out = await exec(tool);
    const shown = [...out.matchAll(/run-(\d\d)/g)].map((m) => m[1]);
    expect(shown).toEqual(["00", "01", "02", "03", "04", "05", "06", "07", "08", "09"]);
  });

  it("C-31 프로젝트에 묶이지 않은 세션 — '프로젝트 없음' 문장으로 던진다, 저장소를 읽지 않는다", async () => {
    const history: SystemJobHistoryReader = { read: vi.fn(() => []) };
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history, getSessionKey: () => "acp:something", timeZone: TZ, now: () => NOW })]);
    expect(await execFail(tool)).toMatch(/not tied to a project/);
    expect(history.read).not.toHaveBeenCalled();
  });

  it("C-39 저장소 read 실패 — 모델 문구로 던진다", async () => {
    const history: SystemJobHistoryReader = {
      read: () => {
        throw new Error("disk gone");
      },
    };
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history, getSessionKey: () => "project:a:cli:main", timeZone: TZ, now: () => NOW })]);
    const out = await execFail(tool);
    expect(out).toContain("disk gone");
    expect(out).toMatch(/do not guess/);
  });

  it("C-39 깨진 줄이 섞인 이력 파일도 나머지는 그대로 센다", async () => {
    store.append("a", line("a", NOW - DAY, { summary: "멀쩡한 줄" }));
    fs.appendFileSync(dataLayout(dataDir).projectState("a").systemJobRunsFile, "{not json\n", "utf-8");
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history: store, getSessionKey: () => "project:a:cli:main", timeZone: TZ, now: () => NOW })]);
    expect(await exec(tool)).toContain("멀쩡한 줄");
  });

  it("C-40 기록 0건 — 오류가 아닌 '돈 적 없음' 결과", async () => {
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history: store, getSessionKey: () => "project:a:cli:main", timeZone: TZ, now: () => NOW })]);
    const out = await exec(tool);
    expect(out).toMatch(/have not run for this project in the last 30 days/);
    expect(out).not.toMatch(/could not be read/);
  });

  it("PM-06 입력은 빈 객체뿐 — 경로·프로젝트를 인자로 받지 않는다", async () => {
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history: store, getSessionKey: () => "project:a:cli:main", timeZone: TZ, now: () => NOW })]) as unknown as Pick<CompositeToolRegistry, "listTools"> & { executeTool(name: string, input: unknown): Promise<unknown> };
    const [definition] = await tool.listTools();
    expect(definition!.inputSchema).toMatchObject({ type: "object", properties: {}, additionalProperties: false });
    await expect(tool.executeTool(SYSTEM_JOBS_HISTORY_TOOL_NAME, { projectId: "b" })).rejects.toThrow(/invalid input — \/projectId: /);
    await expect(tool.executeTool(SYSTEM_JOBS_HISTORY_TOOL_NAME, { path: "state/projects/b/system-jobs-runs.jsonl" })).rejects.toThrow();
  });

  it("PM-06 이 도구는 경로를 받지 않으므로 경로 판정 면제 목록에 있다 (파일 도구의 봉인 거부는 sealed-new-layout.test.ts)", () => {
    expect(isPathExemptToolName(SYSTEM_JOBS_HISTORY_TOOL_NAME)).toBe(true);
    expect(declarePathsFor(SYSTEM_JOBS_HISTORY_TOOL_NAME, {}, { workingDir: dataDir })).toBeUndefined();
  });
});

// T-187 — 실행 시각은 Gateway 현지 날짜·요일·시각, 시간대는 머리 줄에 한 번 (run 20261026_system-jobs-history-local-date §5).
describe("system_jobs_history 현지 시각 (T-187)", () => {
  const F4 = "2026-10-18T22:41:00.000Z"; // 10-25 로그 F-4: 서울 기준 10-19 월요일 07:41
  const NOW_1026 = Date.parse("2026-10-26T00:00:00.000Z");
  const reader = (lines: SystemJobRunLine[]): SystemJobHistoryReader => ({ read: () => lines });
  const runAt = (startedAt: string, summary?: string): SystemJobRunLine => ({
    ...line("a", Date.parse(startedAt), summary ? { summary } : {}),
    startedAt,
  });
  const run = (lines: SystemJobRunLine[], timeZone: string, now = NOW_1026): Promise<string> =>
    exec(new CompositeToolRegistry([createSystemJobsHistoryTool({ history: reader(lines), getSessionKey: () => "project:a:cli:main", timeZone, now: () => now })]));

  it("SJ-01 F-4 재현 — UTC 10-18 22:41 은 서울 10-19 (Monday) 07:41 로 나온다", async () => {
    const out = await run([runAt(F4)], "Asia/Seoul");
    expect(out).toContain("2026-10-19 (Monday) 07:41");
    expect(out).not.toContain("Sunday");
    expect(out).not.toContain("2026-10-18T22:41");
  });

  it("SJ-02 시간대는 머리 줄에 정확히 한 번, 최근 줄에는 없다", async () => {
    const out = await run(
      [runAt(F4, "r1"), runAt("2026-10-20T01:00:00.000Z", "r2"), runAt("2026-10-21T03:30:00.000Z", "r3")],
      "Asia/Seoul",
    );
    expect(out.split("Times are local (UTC+09:00).").length - 1).toBe(1);
    const recent = out.split("\n").filter((l) => /^ {2}- \d{4}-/.test(l));
    expect(recent).toHaveLength(3);
    for (const l of recent) expect(l).not.toContain("UTC+");
  });

  it("SJ-03 New_York 주입 — 같은 이력이 10-18 (Sunday) 18:41, UTC-04:00", async () => {
    const out = await run([runAt(F4)], "America/New_York");
    expect(out).toContain("2026-10-18 (Sunday) 18:41");
    expect(out).toContain("Times are local (UTC-04:00).");
  });

  it("SJ-04 UTC 주입 — 10-18 (Sunday) 22:41, UTC+00:00", async () => {
    const out = await run([runAt(F4)], "UTC");
    expect(out).toContain("2026-10-18 (Sunday) 22:41");
    expect(out).toContain("Times are local (UTC+00:00).");
  });

  it("SJ-05 자리표시·undefined·NaN 이 남지 않는다", async () => {
    for (const zone of ["Asia/Seoul", "America/New_York"]) {
      const out = await run([runAt(F4)], zone);
      for (const bad of ["{{", "undefined", "NaN"]) expect(out).not.toContain(bad);
    }
  });

  it("SJ-06 DST 한계 — 전환 전 실행은 EDT 벽시계, 머리 줄은 지금(EST) 오프셋", async () => {
    const out = await run([runAt("2026-10-30T12:00:00.000Z")], "America/New_York", Date.parse("2026-11-05T00:00:00.000Z"));
    expect(out).toContain("2026-10-30 (Friday) 08:00");
    expect(out).toContain("Times are local (UTC-05:00).");
  });
});
