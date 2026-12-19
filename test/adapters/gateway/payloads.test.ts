import { describe, expect, it } from "vitest";
import {
  buildFinalAgentPayload,
  mapRuntimeWaitToGatewayWait,
} from "../../../src/adapters/gateway/payloads.js";

// ---------------------------------------------------------------------------
// 내부 `wait_timeout`(대기 만료)과 와이어 `timeout`은 **이름이 다른 것이 의도**다.
// 내부에서는 run 종결과 구분해야 하고, 와이어에서는 기존 클라이언트 파싱을 지켜야 한다.
// 이 파일이 그 매핑을 고정한다 — 와이어 status 값 집합이 바뀌면 여기서 깨진다.
// ---------------------------------------------------------------------------
describe("gateway payloads — 대기 만료의 와이어 매핑", () => {
  // TC-3-a
  it("buildFinalAgentPayload: wait_timeout → 와이어 timeout", () => {
    const result = buildFinalAgentPayload({ runId: "run-1", status: "wait_timeout" });
    expect(result.ok).toBe(true);
    expect(result.payload.status).toBe("timeout");
    expect(result.payload.runId).toBe("run-1");
  });

  // TC-3-c
  it("buildFinalAgentPayload: not_found도 와이어 timeout (기존 동작)", () => {
    const result = buildFinalAgentPayload({ runId: "run-2", status: "not_found" });
    expect(result.payload.status).toBe("timeout");
  });

  it("buildFinalAgentPayload: null 스냅샷도 와이어 timeout", () => {
    const result = buildFinalAgentPayload(null);
    expect(result.payload.status).toBe("timeout");
    expect(result.payload.runId).toBe("");
  });

  // TC-3-d — 진짜 run 타임아웃은 별개 경로를 탄다 (회귀).
  it("buildFinalAgentPayload: aborted + abortReason:timeout은 aborted 분기", () => {
    const result = buildFinalAgentPayload({
      runId: "run-3",
      status: "aborted",
      abortReason: "timeout",
      error: "run timed out",
    } as unknown as Parameters<typeof buildFinalAgentPayload>[0]);
    expect(result.payload.status).toBe("timeout");
  });

  it("buildFinalAgentPayload: 일반 abort는 aborted로 남는다", () => {
    const result = buildFinalAgentPayload({
      runId: "run-4",
      status: "aborted",
      abortReason: "user",
      error: "run aborted",
    } as unknown as Parameters<typeof buildFinalAgentPayload>[0]);
    expect(result.payload.status).toBe("aborted");
  });

  // TC-3-b
  it("mapRuntimeWaitToGatewayWait: wait_timeout → 와이어 timeout", () => {
    const result = mapRuntimeWaitToGatewayWait({ runId: "run-5", status: "wait_timeout" });
    expect(result.status).toBe("timeout");
    expect(result.runId).toBe("run-5");
  });

  it("mapRuntimeWaitToGatewayWait: not_found → 와이어 timeout", () => {
    expect(mapRuntimeWaitToGatewayWait({ runId: "run-6", status: "not_found" }).status).toBe("timeout");
  });
});

// T-032 — the finished-run branches, typed by the wire `RunSnapshot` union (no assertion needed).
describe("gateway payloads — 끝난 run 갈래의 와이어 매핑", () => {
  const times = { startedAt: "2026-04-04T00:00:01.000Z", completedAt: "2026-04-04T00:00:02.000Z" };

  it("M1 buildFinalAgentPayload: complete → ok 응답, 결과 텍스트·meta 그대로", () => {
    const result = buildFinalAgentPayload({
      runId: "run-m1",
      status: "complete",
      ...times,
      result: { text: "done", attempt: 2, model: "m" },
    });
    expect(result).toEqual({
      ok: true,
      payload: {
        runId: "run-m1",
        status: "ok",
        summary: "completed",
        result: { payloads: [{ text: "done" }], meta: { attempt: 2, model: "m" } },
      },
    });
  });

  it("M2 buildFinalAgentPayload: error → ok:false, error 문자열 전달", () => {
    const result = buildFinalAgentPayload({ runId: "run-m2", status: "error", ...times, error: "boom" });
    expect(result).toEqual({
      ok: false,
      payload: { runId: "run-m2", status: "error", summary: "boom" },
      error: { code: "UNAVAILABLE", message: "boom" },
    });
  });

  it("M3 mapRuntimeWaitToGatewayWait: aborted + timeout → timeout, 다른 reason → aborted", () => {
    expect(
      mapRuntimeWaitToGatewayWait({ runId: "run-m3", status: "aborted", ...times, abortReason: "timeout", error: "run timed out" }),
    ).toEqual({ runId: "run-m3", status: "timeout", startedAt: times.startedAt, endedAt: times.completedAt, summary: "run timed out" });
    expect(
      mapRuntimeWaitToGatewayWait({ runId: "run-m3b", status: "aborted", ...times, abortReason: "user", error: "run aborted" }),
    ).toEqual({ runId: "run-m3b", status: "aborted", startedAt: times.startedAt, endedAt: times.completedAt, summary: "run aborted" });
  });

  it("M4 mapRuntimeWaitToGatewayWait: complete → ok, error → error", () => {
    expect(mapRuntimeWaitToGatewayWait({ runId: "run-m4", status: "complete", ...times })).toEqual({
      runId: "run-m4",
      status: "ok",
      startedAt: times.startedAt,
      endedAt: times.completedAt,
    });
    expect(mapRuntimeWaitToGatewayWait({ runId: "run-m4b", status: "error", ...times, error: "boom" })).toEqual({
      runId: "run-m4b",
      status: "error",
      startedAt: times.startedAt,
      endedAt: times.completedAt,
      error: "boom",
    });
  });
});
