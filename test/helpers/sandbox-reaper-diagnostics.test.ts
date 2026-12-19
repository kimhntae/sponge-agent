/** reaper 한도 초과 문구 (T-1498) — 사실과 가짜 `ps` 로 본다. 실제 reaper 는 `sandbox-reaper.test.ts` 의 DG-C4~C7. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeReleaseTimeout,
  probeProcesses,
  readTrace,
  type ProcessProbe,
  type ReleaseTimeoutFacts,
  type TraceEntry,
} from "./sandbox-reaper-diagnostics.js";
import { cleanupDir, makeTempDir } from "./temp-dir.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function tempFile(name: string, content: string): string {
  const dir = makeTempDir("sponge-reaper-diagnostics-");
  dirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

/** `ps` 자리에 넣을 실행 파일. */
function fakePs(body: string): string {
  const file = tempFile("fake-ps", `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

describe("readTrace", () => {
  it("DG-C1a 한 줄에 하나씩 읽는다", () => {
    const entries = [
      { at: 1, step: "known", pid: 7, start: "a" },
      { at: 2, step: "trigger", mode: "now", by: "control" },
      { at: 3, step: "sigterm", pid: 7 },
    ];
    const file = tempFile("trace.jsonl", entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    expect(readTrace(file)).toEqual({ entries });
  });

  it("DG-C1b 파일이 없으면 이유를, 비었으면 빈 기록을 돌려준다", () => {
    const empty = tempFile("trace.jsonl", "");
    expect(readTrace(empty).entries).toEqual([]);
    const missing = readTrace(path.join(path.dirname(empty), "missing.jsonl"));
    expect(missing.entries).toEqual([]);
    expect(missing.problem).toContain("ENOENT");
  });

  it("DG-C1c 쓰다 만 마지막 줄은 빼고 앞줄은 살린다", () => {
    const read = readTrace(tempFile("trace.jsonl", `{"at":1,"step":"sigterm","pid":7}\n{"at":2,"st`));
    expect(read.entries).toEqual([{ at: 1, step: "sigterm", pid: 7 }]);
    expect(read.problem).toContain(`{"at":2,"st`);
  });
});

describe("probeProcesses", () => {
  it("DG-C2a pid 마다 상태와 시작 시각을 돌려준다", async () => {
    const command = fakePs(`echo "  11 Ss   Tue Dec  1 09:47:15 2026     "\necho "  12 Z    화 12/ 1 09:47:15 2026"`);
    expect(await probeProcesses([11, 12], { command })).toEqual({
      ok: true,
      processes: new Map([
        [11, { stat: "Ss", start: "Tue Dec  1 09:47:15 2026" }],
        [12, { stat: "Z", start: "화 12/ 1 09:47:15 2026" }],
      ]),
    });
  });

  it("DG-C2b 찾는 pid 가 없어 1 로 끝난 것은 빈 목록이다", async () => {
    expect(await probeProcesses([11], { command: fakePs("exit 1") })).toEqual({ ok: true, processes: new Map() });
  });

  it.each([
    ["실행 파일이 없다", (): string => path.join(path.dirname(fakePs("exit 0")), "missing-ps")],
    ["2 로 끝났다", (): string => fakePs("exit 2")],
    ["오류를 쓰고 1 로 끝났다", (): string => fakePs("echo 'operation not permitted' >&2\nexit 1")],
    ["읽을 수 없는 줄을 냈다", (): string => fakePs("echo nonsense")],
  ])("DG-C2c %s — 거부하지 않고 이유를 돌려준다", async (_label, command) => {
    const probe = await probeProcesses([11], { command: command() });
    expect(probe).toEqual({ ok: false, reason: expect.stringMatching(/\S/) });
  });

  it("DG-C2d ps 가 끝나지 않아도 한도에서 풀린다", async () => {
    const startedAt = performance.now();
    const probe = await probeProcesses([11], { command: fakePs("exec sleep 30"), timeoutMs: 300 });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(probe).toEqual({ ok: false, reason: expect.stringContaining("did not finish within 300ms") });
  });

  it("DG-C2e 한도를 주지 않으면 5초다", async () => {
    const startedAt = performance.now();
    const probe = await probeProcesses([11], { command: fakePs("exec sleep 30") });
    expect(performance.now() - startedAt).toBeLessThan(7_000);
    expect(probe).toEqual({ ok: false, reason: expect.stringContaining("did not finish within 5000ms") });
  }, 10_000);

  it("DG-C2f 넘긴 환경만으로 부른다", async () => {
    const command = fakePs('echo "11 S $PROBE_MARK ${HOME:-no-home}"');
    expect(await probeProcesses([11], { command, env: { PROBE_MARK: "from-env" } })).toEqual({
      ok: true,
      processes: new Map([[11, { stat: "S", start: "from-env no-home" }]]),
    });
  });
});

describe("describeReleaseTimeout", () => {
  const REAPER = 500;
  const alive = { stat: "S", start: "t0" };
  const processes = (...rows: Array<[number, { stat: string; start: string }]>): ProcessProbe => ({ ok: true, processes: new Map(rows) });
  const describeWith = (facts: Partial<ReleaseTimeoutFacts>): string =>
    describeReleaseTimeout({
      reaperPid: REAPER,
      timeoutMs: 12_000,
      timerLateMs: 0,
      timedOutAt: 10_000,
      trace: { entries: [] },
      probe: processes([REAPER, alive]),
      exitHandledDuringDiagnosis: false,
      ...facts,
    });
  const headlineOf = (message: string): string => message.split("\n")[0]!;

  it("DG-C3a 좀비가 아닌 채 있으면 still running", () => {
    expect(headlineOf(describeWith({}))).toBe("sandbox reaper 500 still running after 12000ms");
  });

  it("DG-C3b 좀비면 종료가 처리되지 않은 것이다", () => {
    const message = describeWith({ probe: processes([REAPER, { stat: "Z+", start: "t0" }]) });
    expect(headlineOf(message)).toContain("sandbox reaper 500 ended but its exit was not handled within 12000ms");
    expect(headlineOf(message)).toContain("zombie");
    expect(message).not.toContain("still running");
  });

  it("DG-C3c 목록에 없으면 종료가 처리되지 않은 것이다", () => {
    const message = describeWith({ probe: processes() });
    expect(headlineOf(message)).toBe("sandbox reaper 500 ended but its exit was not handled within 12000ms");
    expect(message).not.toContain("still running");
  });

  it("DG-C3d ps 가 실패했으면 상태를 모른다고 한다", () => {
    const message = describeWith({ probe: { ok: false, reason: "ps broke" } });
    expect(headlineOf(message)).toBe("sandbox reaper 500 did not report its exit within 12000ms (state unknown: ps broke)");
    expect(message).not.toContain("still running");
  });

  it.each([
    [true, "yes"],
    [false, "no"],
  ])("DG-C3e 워커 지연과, 진단 중 exit 처리 여부(%s)", (exitHandledDuringDiagnosis, word) => {
    const message = describeWith({ timerLateMs: 1_234, exitHandledDuringDiagnosis });
    expect(message).toContain("worker timer late by 1234ms");
    expect(message).toContain(`exit handled during diagnosis: ${word}`);
  });

  it("DG-C3f 기억한 대상마다 확인한 상태를 쓴다", () => {
    const entries: TraceEntry[] = [1, 2, 3, 4].map((pid) => ({ at: pid, step: "known", pid, start: "t0" }));
    const message = describeWith({
      trace: { entries },
      probe: processes([REAPER, alive], [1, { stat: "Z", start: "other" }], [2, alive], [4, { stat: "R", start: "other" }]),
    });
    expect(message).toContain("target 1: zombie (Z)\n");
    expect(message).toContain("target 2: alive (S)\n");
    expect(message).toContain("target 3: gone\n");
    expect(message).toMatch(/target 4: .*different process/);
    expect(message.match(/different process/g)).toHaveLength(1);

    expect(describeWith({ trace: { entries }, probe: { ok: false, reason: "x" } })).toContain("target 1: unknown");
    expect(describeWith({})).toContain("no target known");
  });

  it("DG-C3g 단계는 걸린 시간과 함께, ps 는 요약으로 쓴다", () => {
    const message = describeWith({
      trace: {
        entries: [
          { at: 1_000, step: "ps-start", pid: 1 },
          { at: 1_010, step: "ps-end", pid: 1, ms: 10 },
          { at: 1_020, step: "trigger", mode: "now", by: "control" },
          { at: 1_200, step: "ps-start", pid: 1 },
          { at: 1_240, step: "ps-end", pid: 1, ms: 40 },
          { at: 1_250, step: "sigterm", pid: 1 },
          { at: 1_900, step: "ps-start", pid: 1 },
          { at: 1_925, step: "ps-end", pid: 1, ms: 25 },
          { at: 2_000, step: "rm-start", dir: "/d" },
          { at: 2_100, step: "rm-end", dir: "/d" },
        ],
      },
    });
    expect(message.split("\n").filter((line) => line.startsWith("+"))).toEqual([
      '+20ms trigger {"mode":"now","by":"control"}',
      '+250ms sigterm {"pid":1}',
      '+1000ms rm-start {"dir":"/d"}',
      '+1100ms rm-end {"dir":"/d"}',
    ]);
    expect(message).toContain("ps: 3 call(s), longest 40ms, total 75ms, longest gap between starts 700ms");
    expect(message).not.toContain("unfinished");
  });

  it.each([
    ["ps", { at: 4_000, step: "ps-start", pid: 1 }],
    ["rm", { at: 4_000, step: "rm-start", dir: "/d" }],
  ])("DG-C3h 끝나지 않은 %s 는 얼마나 걸리고 있는지 쓴다", (call, entry) => {
    const message = describeWith({ trace: { entries: [entry] } });
    expect(message).toMatch(new RegExp(`unfinished ${call} .*6000ms`));
  });

  it("DG-C3i 기록을 못 읽은 이유와 읽은 줄을 함께 쓴다", () => {
    const partial = describeWith({ trace: { entries: [{ at: 1, step: "sigterm", pid: 1 }], problem: "cut line" } });
    expect(partial).toContain("cut line");
    expect(partial).toContain('+0ms sigterm {"pid":1}');

    const nothing = describeWith({ trace: { entries: [], problem: "ENOENT" } });
    expect(nothing).toContain("ENOENT");
    expect(headlineOf(nothing)).toContain("still running after");
    expect(nothing).toContain("worker timer late by 0ms");
  });
});
