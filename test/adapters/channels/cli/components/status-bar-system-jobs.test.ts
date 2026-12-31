/**
 * 상태바의 시스템 작업 구간 — 사용자 예약과 따로 (T-174 D5, §5 C-23~C-27).
 */
import React from "react";
import { render } from "ink";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { StatusBar, computeCronActivitySegment, computeSystemJobSegment } from "../../../../../src/adapters/channels/cli/components/StatusBar.js";
import { createReplReducer, initialState } from "../../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";

const KO = cliText("ko");
const EN = cliText("en");
const reducer = createReplReducer(KO.repl);
const KEY = "project:stocks:main";

describe("computeSystemJobSegment", () => {
  it("C-24 자기 프로젝트·전역 작업이면 보이고, 다른 프로젝트 작업이면 안 보인다", () => {
    expect(computeSystemJobSegment([{ job: "distill", projectId: "stocks", status: "started" }], KEY, KO.status)).toBe(KO.status.systemJobRunning);
    expect(computeSystemJobSegment([{ job: "retention", status: "started" }], KEY, KO.status)).toBe(KO.status.systemJobRunning);
    expect(computeSystemJobSegment([{ job: "distill", projectId: "secret-other", status: "started" }], KEY, KO.status)).toBeNull();
    expect(computeSystemJobSegment([], KEY, KO.status)).toBeNull();
    expect(computeSystemJobSegment([{ job: "distill", projectId: "stocks", status: "started" }], undefined, KO.status)).toBeNull();
    expect(KO.status.systemJobRunning).toBe("⟳ 시스템 작업 중");
    expect(EN.status.systemJobRunning).toBe("⟳ system job running");
  });

  it("C-23 사용자 예약 구간 문구에 증류라는 말이 없다", () => {
    const now = 1_000_000;
    expect(computeCronActivitySegment([{ jobId: "j", running: true }], KEY, now, EN.status)).toBe("⟳ schedule running");
    expect(computeCronActivitySegment([{ jobId: "j", running: false, nextRunAtMs: now + 3 * 60_000 }], KEY, now, EN.status)).toBe("⟳ schedule in 3m");
    for (const text of [KO.status.cronRunning, KO.status.cronIn(3), EN.status.cronRunning, EN.status.cronIn(3)]) {
      expect(text).not.toMatch(/증류|distill/);
    }
  });
});

describe("reducer — 실행 중인 시스템 작업 목록", () => {
  const activity = (job: string, status: "started" | "finished", projectId?: string) =>
    ({ type: "SYSTEM_JOB_ACTIVITY", activity: { job, ...(projectId ? { projectId } : {}), status } }) as const;

  it("C-25 started → finished 로 사라진다", () => {
    let state = reducer(initialState(), activity("distill", "started", "stocks"));
    expect(state.systemJobs).toHaveLength(1);
    state = reducer(state, activity("distill", "finished", "stocks"));
    expect(state.systemJobs).toEqual([]);
  });

  it("C-26 같은 키 started 두 번 → finished 한 번에 사라짐, 두 작업 중 하나만 끝나면 하나 남음, 연결이 끊기면 비운다", () => {
    let state = reducer(initialState(), activity("distill", "started", "stocks"));
    state = reducer(state, activity("distill", "started", "stocks"));
    state = reducer(state, activity("distill", "finished", "stocks"));
    expect(state.systemJobs).toEqual([]);

    state = reducer(state, activity("distill", "started", "stocks"));
    state = reducer(state, activity("structure-review", "started", "stocks"));
    state = reducer(state, activity("distill", "finished", "stocks"));
    expect(state.systemJobs.map((entry) => entry.job)).toEqual(["structure-review"]);

    state = reducer(state, { type: "CONNECTION_LOST" });
    expect(state.systemJobs).toEqual([]);
  });

  it("전역 작업과 프로젝트 작업은 다른 키다", () => {
    let state = reducer(initialState(), activity("distill", "started", "stocks"));
    state = reducer(state, activity("distill", "started"));
    state = reducer(state, activity("distill", "finished"));
    expect(state.systemJobs).toEqual([{ job: "distill", projectId: "stocks", status: "started" }]);
  });
});

async function renderBar(columns: number, props: Partial<React.ComponentProps<typeof StatusBar>>): Promise<string> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = columns;
  stdout.rows = 24;
  stdout.isTTY = true;
  let out = "";
  stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  const app = render(
    React.createElement(StatusBar, { tokenInput: 1_000, tokenOutput: 500, runStartTime: null, text: KO.status, ...props }),
    { stdout: stdout as never, patchConsole: false, debug: true },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  app.unmount();
  // eslint-disable-next-line no-control-regex
  return out.replace(/\x1B\[[0-9;?]*[A-Za-z]/g, "");
}

describe("상태바 렌더 (C-27)", () => {
  it("모든 표시를 켜도 60열에서 줄이 바뀌지 않는다 (넘치면 말줄임)", async () => {
    const out = await renderBar(60, {
      tokenInput: 123_456,
      tokenOutput: 7_890,
      isRunning: true,
      runStartTime: Date.now(),
      activity: "tool: bash",
      model: "claude-sonnet-5",
      lastRunModel: "gpt-5",
      lastRunSubstituted: true,
      sessionKey: KEY,
      sessionTrust: { reach: "owner-only", trust: "deferred-owner" },
      telegramBound: true,
      cronJobs: [{ jobId: "j", running: true }],
      systemJobs: [{ job: "distill", projectId: "stocks", status: "started" }],
      bypassOn: true,
    });
    expect(out.trim()).not.toBe("");
    expect(out.trim()).not.toContain("\n");
  });

  it("넓은 화면에서는 예약 구간과 시스템 작업 구간이 한 줄에 함께 보인다", async () => {
    const out = await renderBar(120, {
      sessionKey: KEY,
      cronJobs: [{ jobId: "j", running: true }],
      systemJobs: [{ job: "distill", projectId: "stocks", status: "started" }],
    });
    const line = out.split("\n").find((entry) => entry.includes(KO.status.systemJobRunning));
    expect(line).toContain(KO.status.cronRunning);
  });
});

describe("reducer — session.init 스냅샷 (T-184 D3)", () => {
  const activity = (job: string, status: "started" | "finished", projectId?: string) =>
    ({ type: "SYSTEM_JOB_ACTIVITY", activity: { job, ...(projectId ? { projectId } : {}), status } }) as const;
  const snapshot = (jobs: Array<{ job: string; projectId?: string }>) => ({ type: "SYSTEM_JOBS_SNAPSHOT", jobs }) as const;

  it("R-1 스냅샷은 목록을 통째로 바꾼다 — 전에 있던 것은 남지 않는다", () => {
    let state = reducer(initialState(), activity("A", "started", "stocks"));
    state = reducer(state, snapshot([{ job: "B", projectId: "stocks" }, { job: "C" }]));
    expect(state.systemJobs).toEqual([
      { job: "B", projectId: "stocks", status: "started" },
      { job: "C", status: "started" },
    ]);
  });

  it("R-2 빈 스냅샷은 목록을 비운다", () => {
    let state = reducer(initialState(), activity("A", "started", "stocks"));
    state = reducer(state, snapshot([]));
    expect(state.systemJobs).toEqual([]);
  });

  it("R-3 스냅샷 항목은 finished 한 번에 사라진다", () => {
    let state = reducer(initialState(), snapshot([{ job: "B", projectId: "stocks" }]));
    state = reducer(state, activity("B", "finished", "stocks"));
    expect(state.systemJobs).toEqual([]);
  });

  it("R-4 스냅샷 뒤 같은 작업 started 가 와도 하나뿐이고, finished 한 번에 사라진다", () => {
    let state = reducer(initialState(), snapshot([{ job: "B", projectId: "stocks" }]));
    state = reducer(state, activity("B", "started", "stocks"));
    expect(state.systemJobs).toHaveLength(1);
    state = reducer(state, activity("B", "finished", "stocks"));
    expect(state.systemJobs).toEqual([]);
  });

  it("R-5 전역 스냅샷 항목은 같은 이름의 프로젝트 작업 finished 로 지워지지 않는다", () => {
    let state = reducer(initialState(), snapshot([{ job: "B" }]));
    state = reducer(state, activity("B", "finished", "p1"));
    expect(state.systemJobs).toEqual([{ job: "B", status: "started" }]);
  });

  it("R-6 스냅샷 뒤 연결이 끊기면(CONNECTION_LOST) 비운다", () => {
    let state = reducer(initialState(), snapshot([{ job: "B" }]));
    state = reducer(state, { type: "CONNECTION_LOST" });
    expect(state.systemJobs).toEqual([]);
  });

  it("스냅샷으로 채운 전역 작업이 상태바에 보인다", async () => {
    const state = reducer(initialState(), snapshot([{ job: "retention" }]));
    const out = await renderBar(120, { sessionKey: KEY, systemJobs: state.systemJobs });
    expect(out).toContain(KO.status.systemJobRunning);
  });
});
