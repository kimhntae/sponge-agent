/**
 * status RPC 의 systemJobs (T-174 D3) — 옛·새 Gateway·CLI 가 서로의 응답을 읽는다 (§5 C-18·C-19).
 */
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { parseGatewayStatus, type SystemJobStatus } from "../../../src/contracts/gateway/payloads.js";

const base = { ok: true, uptime: 12, activeSessions: 2, pid: 10, keepAlive: [{ kind: "maintenance", jobs: 1 }] };
const line: SystemJobStatus = {
  job: "distill",
  projectId: "stocks",
  running: true,
  lastRunAt: "2026-10-19T19:00:00.000Z",
  lastResult: { outcome: "failed", at: "2026-10-25T04:10:00.000Z", reason: "timeout" },
  consecutiveFailures: 3,
  nextRunAt: "2026-10-25T05:10:00.000Z",
};

describe("parseGatewayStatus — systemJobs", () => {
  it("C-18 systemJobs 없는 옛 Gateway 응답도 파싱되고 systemJobs 는 없다", () => {
    const parsed = parseGatewayStatus(base);
    expect(parsed).toBeDefined();
    expect(parsed?.systemJobs).toBeUndefined();
  });

  it("새 응답의 systemJobs 를 그대로 돌려준다 — 전역 작업은 projectId 없이", () => {
    const global: SystemJobStatus = { job: "retention", running: false, consecutiveFailures: 0 };
    expect(parseGatewayStatus({ ...base, systemJobs: [line, global] })?.systemJobs).toEqual([line, global]);
  });

  it("C-19 새 응답은 systemJobs 를 모르는 옛 스키마도 통과한다 (추가 필드 허용)", () => {
    const oldSchema = Type.Object({
      ok: Type.Literal(true),
      uptime: Type.Number({ minimum: 0 }),
      activeSessions: Type.Integer({ minimum: 0 }),
      defaultModel: Type.Optional(Type.String()),
      pid: Type.Integer({ minimum: 1 }),
      keepAlive: Type.Array(Type.Object({ kind: Type.Literal("maintenance"), jobs: Type.Integer({ minimum: 0 }) })),
    });
    expect(Value.Check(oldSchema, { ...base, systemJobs: [line] })).toBe(true);
  });

  it("원소의 필수 필드가 빠지면 거부한다", () => {
    for (const key of ["job", "running", "consecutiveFailures"] as const) {
      const broken: Record<string, unknown> = { ...line };
      delete broken[key];
      expect(parseGatewayStatus({ ...base, systemJobs: [broken] }), key).toBeUndefined();
    }
  });
});
