/**
 * 계약과 app 별칭이 같은 타입인지 — 타입 수준 잠금 (run 20261014_contract-types-residual-c §5 T1~T3).
 * `pnpm typecheck`(tsconfig.test.json) 가 판정한다. 런타임 단언은 파일이 비어 보이지 않게 하는 최소한이다.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { CronConfig as ContractCronConfig } from "../../src/contracts/cron/config.js";
import type {
  AgentServiceLike,
  ChatHistoryStatus,
  PipelineSubmitParams,
  RunSnapshotShape,
  RunStatus,
  RuntimeAbortResult,
  RuntimeRunParams,
  TerminalRunStatus,
  WaitResultShape,
} from "../../src/contracts/runtime.js";
import type {
  AgentAbortPayload,
  ChatHistoryPayload,
  RunSnapshot as WireRunSnapshot,
} from "../../src/contracts/gateway/payloads.js";
import {
  isTerminalRunStatus,
  type RunSnapshot,
  type RunStatus as AppRunStatus,
  type TerminalRunStatus as AppTerminalRunStatus,
  type WaitResult,
} from "../../src/app/agent/run-store.js";
import type { CronConfig as AppCronConfig } from "../../src/app/cron/types.js";

describe("계약 ↔ app 별칭", () => {
  it("T1 RunSnapshot·WaitResult 는 계약 모양과 같은 타입이다", () => {
    expectTypeOf<RunSnapshot>().toEqualTypeOf<RunSnapshotShape>();
    expectTypeOf<WaitResult>().toEqualTypeOf<WaitResultShape>();
  });

  it("T2 S1 WaitResultShape 의 status 는 리터럴 다섯 갈래이고, 임의 키 접근은 타입 오류다 — 인덱스 시그니처가 없다", () => {
    // A parameter keeps the declared union (assignment narrowing would shrink it to the literal).
    const inspect = (wide: WaitResultShape): string => {
      expectTypeOf(wide.status).toEqualTypeOf<"complete" | "error" | "aborted" | "wait_timeout" | "not_found">();
      // @ts-expect-error — the finished-run branch is a full shape now, not `[key: string]: unknown`.
      void wide.noSuchField;
      return wide.status;
    };
    expect(inspect({ runId: "r", status: "not_found" })).toBe("not_found");
  });

  it("S2 RunSnapshotShape 의 aborted 는 status 갈래와 짝이 맞는다", () => {
    expectTypeOf<Extract<RunSnapshotShape, { status: "aborted" }>["aborted"]>().toEqualTypeOf<true>();
    expectTypeOf<Extract<RunSnapshotShape, { status: "complete" }>["aborted"]>().toEqualTypeOf<false>();
    expectTypeOf<Extract<RunSnapshotShape, { status: "error" }>["aborted"]>().toEqualTypeOf<false>();
    const base = {
      runId: "r",
      sessionId: "s",
      sessionKey: "k",
      acceptedAt: "a",
      startedAt: null,
      completedAt: null,
      attempts: 1,
      modelTrace: [],
      result: null,
      error: null,
      abortReason: null,
    };
    // @ts-expect-error — a completed run cannot claim to be aborted.
    const mismatched: RunSnapshotShape = { ...base, status: "complete", aborted: true };
    const matched: RunSnapshotShape = { ...base, status: "aborted", aborted: true };
    expect([mismatched.status, matched.status]).toEqual(["complete", "aborted"]);
  });

  it("S3 RunStatus·TerminalRunStatus 는 contracts 와 app 이 같은 타입이다", () => {
    expectTypeOf<AppRunStatus>().toEqualTypeOf<RunStatus>();
    expectTypeOf<AppTerminalRunStatus>().toEqualTypeOf<TerminalRunStatus>();
    expectTypeOf<TerminalRunStatus>().toEqualTypeOf<"complete" | "error" | "aborted">();
    expectTypeOf<RunSnapshotShape["status"]>().toEqualTypeOf<TerminalRunStatus>();
  });

  it("S4 내부 스냅샷은 단언 없이 wire RunSnapshot 에 대입되고, wire status 도 종료 세 리터럴이다", () => {
    expectTypeOf<RunSnapshotShape>().toMatchTypeOf<WireRunSnapshot>();
    expectTypeOf<WireRunSnapshot["status"]>().toEqualTypeOf<"complete" | "error" | "aborted">();
  });

  it("S5 isTerminalRunStatus 는 TerminalRunStatus 타입 가드다", () => {
    expectTypeOf(isTerminalRunStatus).guards.toEqualTypeOf<TerminalRunStatus>();
    expect(isTerminalRunStatus("streaming")).toBe(false);
    expect(isTerminalRunStatus("aborted")).toBe(true);
  });

  it("T3 app 의 CronConfig 는 contracts 의 CronConfig 와 같은 타입이다", () => {
    expectTypeOf<AppCronConfig>().toEqualTypeOf<ContractCronConfig>();
  });
});

describe("T-1293 abort·기록 조회 status 는 리터럴 union 이다", () => {
  it("T1 RuntimeAbortResult 둘째 갈래의 status 는 TerminalRunStatus — 임의 문자열은 타입 오류", () => {
    expectTypeOf<Exclude<RuntimeAbortResult, { status: "not_found" }>["status"]>().toEqualTypeOf<TerminalRunStatus>();
    // @ts-expect-error — "running" is not a status an abort result can carry.
    const running: RuntimeAbortResult = { runId: "r", status: "running", aborted: false };
    const ok: RuntimeAbortResult[] = [
      { runId: "r", status: "complete", aborted: false },
      { runId: "r", status: "error", aborted: false },
      { runId: "r", status: "aborted", aborted: true, reason: "aborted" },
      { runId: "r", status: "not_found", aborted: false },
    ];
    expect([running, ...ok]).toHaveLength(5);
  });

  it("T2 ChatHistoryStatus 는 ok·not_found 둘이고 getChatHistory·ChatHistoryPayload 가 다른 값을 거부한다", () => {
    expectTypeOf<ChatHistoryStatus>().toEqualTypeOf<"ok" | "not_found">();
    expectTypeOf<ReturnType<AgentServiceLike["getChatHistory"]>["status"]>().toEqualTypeOf<ChatHistoryStatus>();
    // @ts-expect-error — "done" is not a history status.
    const done: ChatHistoryStatus = "done";
    // @ts-expect-error — the wire payload rejects it too.
    const payload: ChatHistoryPayload = { status: "done", sessionKey: "k", messages: [] };
    expect([done, payload]).toHaveLength(2);
  });

  it("T3 wire 선언은 계약과 같은 선언을 쓴다", () => {
    expectTypeOf<ChatHistoryPayload["status"]>().toEqualTypeOf<ChatHistoryStatus>();
    expectTypeOf<AgentAbortPayload>().toEqualTypeOf<RuntimeAbortResult>();
  });
});

describe("pastToolLines 는 in-process 제출 계약에만 있다 (T-1920·T-2020)", () => {
  it("C9 TR-16 wire 의 RuntimeRunParams 에는 없고, PipelineSubmitParams 는 \"trace\" 만 받는다", () => {
    expectTypeOf<RuntimeRunParams>().not.toHaveProperty("pastToolLines");
    expectTypeOf<PipelineSubmitParams["pastToolLines"]>().toEqualTypeOf<"trace" | undefined>();
    // @ts-expect-error — "trace" is the only value; the old "omit" (T-1920) is gone.
    const keep: PipelineSubmitParams = { sessionKey: "project:main:x", message: "m", pastToolLines: "omit" };
    expect(keep.message).toBe("m");
  });
});

describe("runDate 는 in-process 제출 계약에만 있다 (T-2027)", () => {
  it("CD-13 wire 의 RuntimeRunParams 에는 없고, PipelineSubmitParams 는 시작 시각이나 \"in-message\" 만 받는다", () => {
    expectTypeOf<RuntimeRunParams>().not.toHaveProperty("runDate");
    expectTypeOf<PipelineSubmitParams["runDate"]>().toEqualTypeOf<{ readonly atMs: number } | "in-message" | undefined>();
    // @ts-expect-error — the start time or "in-message"; absent means the attempt's own time.
    const other: PipelineSubmitParams = { sessionKey: "project:main:x", message: "m", runDate: "today" };
    expect(other.message).toBe("m");
  });
});

describe("pastRunLimit 는 in-process 제출 계약에만 있다 (T-2153)", () => {
  it("PL-1 wire 의 RuntimeRunParams 에는 없고, PipelineSubmitParams 는 수를 받는다", () => {
    expectTypeOf<RuntimeRunParams>().not.toHaveProperty("pastRunLimit");
    expectTypeOf<PipelineSubmitParams["pastRunLimit"]>().toEqualTypeOf<number | undefined>();
  });
});
