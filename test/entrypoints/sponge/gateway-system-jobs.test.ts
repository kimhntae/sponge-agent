/**
 * `sponge gateway status` 의 시스템 작업 줄과 상주 사유 문구 (T-174 D3·D4, §5 C-20·C-21).
 */
import { describe, expect, it } from "vitest";
import type { SystemJobStatus } from "../../../src/contracts/gateway/payloads.js";
import { formatKeepAliveReasons, formatSystemJobLines } from "../../../src/entrypoints/sponge/commands/gateway.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";

const local = (y: number, mo: number, d: number, h: number, mi: number): string => new Date(y, mo - 1, d, h, mi).toISOString();
const NOW = new Date(2026, 9, 25, 12, 0).getTime();

const jobs: SystemJobStatus[] = [
  { job: "distill", projectId: "a", running: false, lastRunAt: local(2026, 10, 19, 4, 0), consecutiveFailures: 0, nextRunAt: local(2026, 10, 26, 4, 0) },
  { job: "distill", projectId: "b", running: true, lastRunAt: local(2026, 10, 20, 4, 1), consecutiveFailures: 0, nextRunAt: local(2026, 10, 27, 4, 0) },
  {
    job: "distill",
    projectId: "daily",
    running: false,
    lastRunAt: local(2026, 10, 12, 4, 0),
    lastResult: { outcome: "failed", at: local(2026, 10, 25, 4, 0), reason: "timeout" },
    consecutiveFailures: 3,
    nextRunAt: local(2026, 10, 25, 16, 0),
  },
  { job: "structure-review", projectId: "a", running: false, consecutiveFailures: 0, nextRunAt: local(2026, 10, 25, 11, 0) },
  { job: "structure-review", projectId: "b", running: false, consecutiveFailures: 0, nextRunAt: local(2026, 10, 26, 4, 0) },
];

describe("formatSystemJobLines — 작업당 한 줄", () => {
  it("C-20 작업당 정확히 한 줄: 프로젝트 수·가장 최근 성공·가장 이른 다음 예정·실행 중·연속 실패 프로젝트", () => {
    const lines = formatSystemJobLines(spongeText("ko").gateway, jobs, NOW);
    expect(lines).toEqual([
      "  시스템 작업 distill: 프로젝트 3개 · 마지막 성공 10-20 04:01 · 다음 10-25 16:00 · 실행 중 · 연속 실패 중: daily(3회)",
      "  시스템 작업 structure-review: 프로젝트 2개 · 마지막 성공 없음 · 다음 지금",
    ]);
  });

  it("영어도 같은 모양 — 전역 작업은 global", () => {
    const lines = formatSystemJobLines(
      spongeText("en").gateway,
      [...jobs.slice(0, 1), { job: "retention", running: false, consecutiveFailures: 0 }],
      NOW,
    );
    expect(lines).toEqual([
      "  System job distill: 1 project · last success 10-19 04:00 · next 10-26 04:00",
      "  System job retention: global · last success none · next none",
    ]);
  });

  it("옛 Gateway 처럼 작업이 없으면 줄도 없다", () => {
    expect(formatSystemJobLines(spongeText("ko").gateway, [], NOW)).toEqual([]);
  });
});

describe("상주 사유 — 시스템 작업 (D4)", () => {
  it("C-21 wire kind 는 maintenance 그대로, 문구는 증류가 아니라 시스템 작업", () => {
    expect(formatKeepAliveReasons(spongeText("ko").gateway, [{ kind: "maintenance", jobs: 2 }])).toBe("시스템 작업 진행 중 2건");
    const en = formatKeepAliveReasons(spongeText("en").gateway, [{ kind: "maintenance", jobs: 2 }]);
    expect(en).toBe("2 system jobs in progress");
    expect(en).not.toContain("distillation");
  });
});
