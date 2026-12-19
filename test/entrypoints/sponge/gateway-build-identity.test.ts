/**
 * CLI 의 "같은 빌드인가" 판정 (T-1734) — design §5 Q-1~11. 식별을 못 읽은 Gateway(T-1891) — Q-3·Q-12·Q-13·C16·S-1.
 *
 * `queryGatewayStatus` 는 읽은 `status` 의 `build` 를 자기 식별과 비교한다. 교체 흐름(`ensureCompatibleGateway`)은 그대로이고,
 * 여기서는 그 흐름에 빌드 판정이 들어갔을 때 교체가 한 번에 끝나는지(Q-7), 남의 Gateway 를 건드리지 않는지(Q-8)를 본다.
 */
import { describe, expect, it } from "vitest";
import {
  handleGatewayCommand,
  createLocalBuildReader,
  ensureCompatibleGateway,
  formatEnsureFailure,
  queryGatewayStatus,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import type { GatewayCommandDeps } from "../../../src/entrypoints/sponge/commands/gateway.js";
import type { GatewayStatusPayload } from "../../../src/contracts/gateway/payloads.js";
import { GatewayProtocolMismatchError } from "../../../src/adapters/channels/cli/gateway-rpc.js";
import { harness, sideEffects, type World } from "./gateway-world.js";

const P = 4101;
const R = 4202;
const NEW = 200;
const URL = "ws://localhost:3555";
const IDLE = { activeRuns: 0, clients: 0 };

const status = (extra: Partial<GatewayStatusPayload> = {}): Record<string, unknown> => ({
  ok: true,
  uptime: 1,
  activeSessions: 0,
  pid: P,
  keepAlive: [],
  ...extra,
});

const answers = (payload: Record<string, unknown>) => async (): Promise<Record<string, unknown>> => payload;

describe("queryGatewayStatus — status 의 build 를 자기 식별과 비교한다", () => {
  it("Q-1 식별이 같으면 ok", async () => {
    const result = await queryGatewayStatus(URL, answers(status({ build: "a" })), "a");
    expect(result).toMatchObject({ kind: "ok", status: { build: "a", pid: P } });
  });

  it("Q-2 식별이 다르면 incompatible — activity·pid 를 그대로 싣는다", async () => {
    const result = await queryGatewayStatus(URL, answers(status({ build: "b", activity: { activeRuns: 1, clients: 2 } })), "a");
    expect(result).toEqual({ kind: "incompatible", pid: P, activity: { activeRuns: 1, clients: 2 } });
  });

  it("Q-3 build 가 없으면(식별을 못 읽은 Gateway) 비교하지 않는다 — 번호 판정만 남아 ok (T-1891)", async () => {
    const result = await queryGatewayStatus(URL, answers(status({ activity: IDLE })), "a");
    expect(result).toMatchObject({ kind: "ok", status: { pid: P } });
  });

  it("Q-13 build 가 없어도 프로토콜 거절은 그대로 incompatible — 모르는 식별이 번호 거절을 덮지 않는다", async () => {
    const result = await queryGatewayStatus(
      URL,
      async () => {
        throw new GatewayProtocolMismatchError(44, IDLE);
      },
      "a",
    );
    expect(result).toEqual({ kind: "incompatible", gatewayProtocol: 44, activity: IDLE });
  });

  it("Q-4 내 식별을 모르면 비교하지 않는다 — 번호 판정만 남아 ok", async () => {
    expect(await queryGatewayStatus(URL, answers(status({ build: "b" })), undefined)).toMatchObject({ kind: "ok" });
    expect(await queryGatewayStatus(URL, answers(status()), undefined)).toMatchObject({ kind: "ok" });
  });

  it("Q-5 프로토콜 거절은 지금과 같은 incompatible(번호·activity)", async () => {
    const result = await queryGatewayStatus(
      URL,
      async () => {
        throw new GatewayProtocolMismatchError(44, IDLE);
      },
      "a",
    );
    expect(result).toEqual({ kind: "incompatible", gatewayProtocol: 44, activity: IDLE });
  });

  it("Q-6 status 를 못 읽으면 지금과 같은 incompatible(정보 없음)", async () => {
    expect(await queryGatewayStatus(URL, answers({ ok: true, uptime: 1 }), "a")).toEqual({ kind: "incompatible" });
  });
});

/**
 * A harness whose `status` goes through the real `queryGatewayStatus` with `local` as this CLI's identity: the world's
 * query says what the Gateway reports (its `build`), and the CLI judges it the way the real assembly does.
 */
function buildWorld(world: Partial<World>, local: string): { deps: GatewayCommandDeps; h: ReturnType<typeof harness> } {
  const h = harness(world);
  const base = h.deps.queryStatus;
  const deps: GatewayCommandDeps = {
    ...h.deps,
    queryStatus: async (): Promise<GatewayStatusQuery> => {
      const query = await base();
      if (query.kind !== "ok") return query;
      return queryGatewayStatus(URL, answers({ ok: true, ...query.status }), local);
    },
  };
  return { deps, h };
}

const reporting = (build: string, activity = IDLE): GatewayStatusQuery => ({
  kind: "ok",
  status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], build, activity },
});

describe("ensureCompatibleGateway — 빌드가 다른 한가한 Gateway 는 한 번 바꾸고, 바꾼 뒤에는 같다", () => {
  it("Q-7 교체 정확히 1회 → 새 Gateway 의 재판정은 같은 빌드, 이어지는 두 번째 ensure 는 교체 0회", async () => {
    const { deps, h } = buildWorld({ pid: P, query: reporting("old"), queryAfterLaunch: reporting("new"), nextPid: NEW }, "new");
    const restarted: number[] = [];
    const first = await ensureCompatibleGateway(deps, { onRestart: (pid) => restarted.push(pid) });
    expect(first).toEqual({ status: "replaced", stoppedPid: P, result: { status: "started", mode: "session", pid: NEW } });
    expect(restarted).toEqual([P]);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`, "spawn"]);
    expect(await deps.queryStatus()).toMatchObject({ kind: "ok", status: { build: "new", pid: NEW } });

    const second = await ensureCompatibleGateway(deps);
    expect(second).toEqual({ status: "already", pid: NEW });
    expect(h.calls.filter((c) => c.startsWith("sigterm:"))).toHaveLength(1);
    expect(h.calls.filter((c) => c === "spawn")).toHaveLength(1);
  });

  it("Q-8 빌드가 다른데 응답 pid 가 pid 파일과 다르면(남의 Gateway) 멈추지 않고 foreign 으로 막힌다", async () => {
    const { deps, h } = buildWorld({ pid: P, responderPid: R, query: reporting("old") }, "new");
    const result = await ensureCompatibleGateway(deps);
    expect(result).toEqual({ status: "blocked", reason: "foreign", pid: R });
    expect(h.calls.filter((c) => c.startsWith("sigterm:"))).toEqual([]);
  });

  it("Q-9 빌드가 다르고 run 이 진행 중이면 교체하지 않고 busy 안내", async () => {
    const { deps, h } = buildWorld({ pid: P, query: reporting("old", { activeRuns: 1, clients: 0 }) }, "new");
    const result = await ensureCompatibleGateway(deps);
    expect(result).toMatchObject({ status: "incompatible", verdict: { action: "inform", why: "busy" } });
    expect(sideEffects(h.calls)).toEqual([]);
  });

  it("Q-11 번호 없는 incompatible 의 안내 문구에 undefined·NaN 이 없다", async () => {
    // The relaunched Gateway still reports another build: the replacement happens once and the CLI says so.
    const { deps } = buildWorld({ pid: P, query: reporting("old"), queryAfterLaunch: reporting("still-old"), nextPid: NEW }, "new");
    const result = await ensureCompatibleGateway(deps);
    expect(result).toMatchObject({ status: "incompatible", verdict: { action: "restart", pid: NEW } });
    const text = formatEnsureFailure(deps, result as Parameters<typeof formatEnsureFailure>[1]);
    expect(text).toContain("여전히 버전이 다릅니다");
    expect(text).not.toMatch(/undefined|NaN/);
    const busy = buildWorld({ pid: P, query: reporting("old", { activeRuns: 2, clients: 1 }) }, "new");
    const busyResult = await ensureCompatibleGateway(busy.deps);
    expect(formatEnsureFailure(busy.deps, busyResult as Parameters<typeof formatEnsureFailure>[1])).not.toMatch(/undefined|NaN/);
  });
});

describe("createLocalBuildReader — 한 조립에서 CLI 식별은 한 번 읽는다", () => {
  it("Q-10 세 번 불러도 읽기는 1회, 같은 값", async () => {
    let reads = 0;
    const read = createLocalBuildReader(async () => {
      reads += 1;
      return "0.1.0+abc";
    });
    const values = await Promise.all([read(), read(), read()]);
    expect(values).toEqual(["0.1.0+abc", "0.1.0+abc", "0.1.0+abc"]);
    expect(reads).toBe(1);
  });
});

const reportingNoBuild = (activity = IDLE): GatewayStatusQuery => ({
  kind: "ok",
  status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], activity },
});

describe("식별을 못 읽은 Gateway(build 없음) — 다른 빌드로 보지 않는다 (T-1891)", () => {
  it("Q-12 build 를 싣지 않는 한가한 Gateway 는 교체 0회, 두 번째 ensure 도 같은 Gateway 에 붙는다", async () => {
    const { deps, h } = buildWorld({ pid: P, query: reportingNoBuild() }, "new");
    expect(await ensureCompatibleGateway(deps)).toEqual({ status: "already", pid: P });
    expect(await ensureCompatibleGateway(deps)).toEqual({ status: "already", pid: P });
    expect(sideEffects(h.calls)).toEqual([]);
  });

  it("C16 install — 등록 뒤 응답한 status 에 build 가 없어도 exit 0, 무응답·보호 폴더 문구 없음", async () => {
    const { deps, h } = buildWorld({ query: reportingNoBuild(), nextPid: NEW }, "new");
    expect(await handleGatewayCommand(["install"], deps)).toBe(0);
    expect(h.calls).toContain("install");
    expect(h.err.join("")).not.toContain("응답하지 않았습니다");
    expect(h.err.join("")).not.toContain("보호");
  });

  it("S-1 status — build 없는 응답에 \"버전이 다른 Gateway\" 경고·restart 안내가 없다", async () => {
    const { deps, h } = buildWorld({ pid: P, query: reportingNoBuild() }, "new");
    expect(await handleGatewayCommand(["status"], deps)).toBe(0);
    const out = h.out.join("") + h.err.join("");
    expect(out).not.toContain("버전이 다른 Gateway");
    expect(out).not.toContain("sponge gateway restart");
  });
});
