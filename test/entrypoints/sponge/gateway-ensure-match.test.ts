/**
 * T-1535 — `matchEnsureResult`: 기동 결과를 `failed`·`started`·`attached` 중 정확히 한 갈래로 보낸다.
 * 갈래는 값만 돌려주고, 함수는 어디에도 쓰지 않는다(출력 대상은 호출부가 고른다).
 */
import { describe, expect, it, vi } from "vitest";
import {
  ensureCompatibleGateway,
  formatEnsureFailure,
  matchEnsureResult,
  type CompatibleGatewayResult,
  type EnsureGatewayResult,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { harness } from "./gateway-world.js";

const P = 4101;
const R = 4202;

function branches() {
  return {
    failed: vi.fn((_notice: string) => "failed-value"),
    started: vi.fn((_result: unknown) => "started-value"),
    attached: vi.fn((_result: unknown) => "attached-value"),
  };
}

const calls = (report: ReturnType<typeof branches>): number[] => [
  report.failed.mock.calls.length,
  report.started.mock.calls.length,
  report.attached.mock.calls.length,
];

describe("T-1535 M1 — 실패 상태는 formatEnsureFailure 의 문구로 failed 를 부른다", () => {
  const RESULTS: ReadonlyArray<[string, Exclude<EnsureGatewayResult, { status: "started" | "already" | "joined" }>]> = [
    ["blocked foreign", { status: "blocked", reason: "foreign", pid: R }],
    ["blocked port-taken", { status: "blocked", reason: "port-taken" }],
    ["failed unresponsive", { status: "failed", failure: { kind: "unresponsive", pid: P } }],
    ["failed restart-stuck", { status: "failed", failure: { kind: "restart-stuck", pid: P } }],
    ["failed spawn-error", { status: "failed", failure: { kind: "spawn-error", error: "boom" } }],
  ];

  async function check(h: ReturnType<typeof harness>, result: Parameters<typeof formatEnsureFailure>[1]) {
    const report = branches();
    expect(matchEnsureResult(h.deps, result, report)).toBe("failed-value");
    expect(calls(report)).toEqual([1, 0, 0]);
    expect(report.failed).toHaveBeenCalledWith(formatEnsureFailure(h.deps, result));
    expect([...h.out, ...h.err]).toEqual([]);
  }

  it.each(RESULTS)("%s", async (_name, result) => {
    await check(harness(), result);
  });

  it("incompatible (바쁜 Gateway 에서 얻은 결과)", async () => {
    const h = harness({
      pid: P,
      query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 1, clients: 0 } },
    });
    const result = await ensureCompatibleGateway(h.deps);
    if (result.status !== "incompatible") throw new Error(`incompatible 이 아니다: ${result.status}`);
    await check(h, result);
  });
});

describe("T-1535 M2 — 성공 상태는 안쪽 결과를 그대로 넘긴다", () => {
  const RESULTS = [
    { result: { status: "started", mode: "session", pid: P }, branch: "started" },
    { result: { status: "already", pid: P }, branch: "attached" },
    { result: { status: "joined", pid: P }, branch: "attached" },
  ] as const;

  const CASES = RESULTS.flatMap(({ result, branch }) => [
    { name: result.status, input: result as CompatibleGatewayResult, inner: result, branch },
    { name: `replaced ${result.status}`, input: { status: "replaced", stoppedPid: P, result } as CompatibleGatewayResult, inner: result, branch },
  ]);

  it.each(CASES)("$name → $branch", ({ input, inner, branch }) => {
    const h = harness();
    const report = branches();
    expect(matchEnsureResult(h.deps, input, report)).toBe(`${branch}-value`);
    expect(calls(report)).toEqual(branch === "started" ? [0, 1, 0] : [0, 0, 1]);
    expect(report[branch].mock.calls[0]![0]).toBe(inner);
    expect([...h.out, ...h.err]).toEqual([]);
  });
});

describe("T-1535 M3 — 갈래의 반환값을 그대로 돌려준다", () => {
  it("Promise 도 감싸지 않는다", async () => {
    const value = matchEnsureResult(harness().deps, { status: "already", pid: P }, {
      failed: async () => 1,
      started: async () => 2,
      attached: async () => 3,
    });
    expect(await value).toBe(3);
  });
});

describe("T-1535 M4 — 모르는 상태는 어느 갈래도 부르지 않고 던진다", () => {
  const unknown = { status: "k6-probe" } as unknown as EnsureGatewayResult;

  it.each([
    ["그대로", unknown as CompatibleGatewayResult],
    ["replaced 안", { status: "replaced", stoppedPid: P, result: unknown } as unknown as CompatibleGatewayResult],
  ] as const)("%s", (_name, input) => {
    const report = branches();
    expect(() => matchEnsureResult(harness().deps, input, report)).toThrow(/k6-probe/);
    expect(calls(report)).toEqual([0, 0, 0]);
  });
});
