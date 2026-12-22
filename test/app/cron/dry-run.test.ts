import { describe, it, expect, vi } from "vitest";
import { createCronDryRun } from "../../../src/app/cron/dry-run.js";
import type { AttemptExecutor, AttemptInput } from "../../../src/contracts/execution.js";
import {
  TOOL_POLICY_DENIAL_PREFIX,
  executeToolCall,
} from "../../../src/adapters/providers/_common/tool-executor.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import type { ToolCallHooks, ToolDenial } from "../../../src/contracts/tools/registry.js";
import { TrustClampPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { CRON_SESSION_TRUST } from "../../../src/core/routing/session-trust.js";
import { listKnownTools } from "../../helpers/listed-tools.js";

const SESSION = "project:stocks:cron:job-1";

/**
 * 모델이 도구를 부르고 결과가 돌아오는 상황을 재현한다.
 *
 * ⚠️ **이 가짜는 실제 funnel의 계약을 따라야 한다.** 2026-09-13 이전 버전은 거부 시에도
 * 콜백을 불러줬는데, 실제 `executeToolCall`은 거부 경로에서 조기 반환해 콜백을 하나도
 * 부르지 않았다 — 그래서 점검은 어떤 거부도 못 잡았고 이 테스트는 초록불이었다.
 * 아래 `실제 funnel 연동` 블록이 그 가정을 코드로 검증한다.
 */
function executorThat(
  calls: Array<{ tool: string; denied: boolean }>,
): { executor: AttemptExecutor; seen: AttemptInput[] } {
  const seen: AttemptInput[] = [];
  const executor: AttemptExecutor = async (input) => {
    seen.push(input);
    calls.forEach(({ tool, denied }, i) => {
      const id = `tool-${i}`;
      input.onToolCall?.(id, tool, {});
      // T-180: the check learns of a refusal from this callback, which the real funnel fires before the result.
      if (denied) input.onToolDenied?.({ id, name: tool, input: {} }, { layer: "global" });
      input.onToolResult?.(
        id,
        denied ? `${TOOL_POLICY_DENIAL_PREFIX} 이 세션은 읽기 전용입니다.]` : "ok",
        denied,
      );
    });
    return { assistantText: "done" } as never;
  };
  return { executor, seen };
}

function makePort(executor: AttemptExecutor | undefined, logger?: unknown) {
  return createCronDryRun({
    robots: async () => "allowed",
    executor: () => executor,
    resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    ...(logger ? { logger: logger as never } : {}),
  });
}

describe("createCronDryRun — 거부 접두 식별 (DR-21; skill_run 의 DR-18~20 은 T-1179 에서 도구와 함께 삭제)", () => {
  /** 도구가 지정한 결과 문자열을 돌려주는 실행기. */
  function executorReturning(results: Array<{ tool: string; result: string; denied?: ToolDenial }>): AttemptExecutor {
    return async (input) => {
      results.forEach(({ tool, result, denied }, i) => {
        input.onToolCall?.(`t-${i}`, tool, {});
        if (denied) input.onToolDenied?.({ id: `t-${i}`, name: tool, input: {} }, denied);
        input.onToolResult?.(`t-${i}`, result, false);
      });
      return { assistantText: "done" } as never;
    };
  }
  const blockedFor = async (results: Array<{ tool: string; result: string; denied?: ToolDenial }>) =>
    (await makePort(executorReturning(results)).inspect({ prompt: "x", sessionKey: SESSION }));

  it("DR-21 기존 정책·권한 모드 접두 식별은 그대로다 (회귀)", async () => {
    const report = await blockedFor([
      { tool: "bash", result: `${TOOL_POLICY_DENIAL_PREFIX} x]`, denied: { layer: "global" } },
      { tool: "web_fetch", result: `[DENIED by permission mode: y]`, denied: { layer: "bash-permission" } },
    ]);
    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "bash", reasons: ["policy"] }, { tool: "web_fetch", reasons: ["policy"] }], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });
});

describe("createCronDryRun", () => {
  it("정책에 막힌 도구 이름을 모아 보고한다", async () => {
    const { executor } = executorThat([
      { tool: "bash", denied: true },
      { tool: "web_fetch", denied: false },
    ]);

    const report = await makePort(executor).inspect({ prompt: "매일 브리핑", sessionKey: SESSION });

    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "bash", reasons: ["policy"] }], unavailableTools: [], readsExternalContent: true, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("막힌 도구가 없으면 빈 목록", async () => {
    const { executor } = executorThat([{ tool: "web_fetch", denied: false }]);

    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });

    expect(report).toEqual({ ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: true, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("점검 run은 실제 크론 run과 **같은 신뢰 좌표**로 돈다 — 다르면 다른 세계를 검사하는 것", async () => {
    const { executor, seen } = executorThat([]);

    await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });

    expect(seen[0]?.sessionTrust).toEqual({ reach: "owner-only", trust: "deferred-owner" });
    // T-545: 손으로 복제한 값이 아니라 판정 함수가 등록된 크론에 돌려주는 바로 그 상수다
    expect(seen[0]?.sessionTrust).toBe(CRON_SESSION_TRUST);
  });

  it("점검 run은 전용 세션 키를 쓴다 — 잡의 실제 세션을 오염시키지 않는다", async () => {
    const { executor, seen } = executorThat([]);

    await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });

    expect(seen[0]?.sessionKey).not.toBe(SESSION);
    expect(seen[0]?.sessionKey).toContain("stocks"); // 프로젝트는 물려받는다(사용량 집계)
  });

  it("실행기가 던져도 예외를 흘리지 않는다 — 점검 실패가 등록 실패가 되면 안 된다", async () => {
    const executor: AttemptExecutor = async () => {
      throw new Error("provider unavailable");
    };

    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });

    expect(report.ok).toBe(false);
    if (!report.ok) expect(report.reason).toContain("provider unavailable");
  });

  it("실행기가 아직 없으면 침묵하지 않고 실패로 보고한다", async () => {
    const report = await makePort(undefined).inspect({ prompt: "x", sessionKey: SESSION });

    expect(report.ok).toBe(false);
  });

  it("실패를 로그로도 남긴다", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
    const executor: AttemptExecutor = async () => {
      throw new Error("boom");
    };

    await makePort(executor, logger).inspect({ prompt: "x", sessionKey: SESSION });

    expect(logger.warn).toHaveBeenCalledWith("cron.dry_run.failed", expect.anything());
  });
});

/**
 * 실제 funnel 연동 — 이 블록이 위의 가짜가 진짜 계약을 흉내내는지 증명한다.
 *
 * 가짜 executor로만 검증하면 "내 가정이 맞다"만 확인된다. 실제 `executeToolCall`에
 * 거부 정책을 물려 dry-run의 콜백을 그대로 연결하고, 거부가 관측되는지 본다.
 */
describe("createCronDryRun — 실제 executeToolCall과 연동", () => {
  const signal = new AbortController().signal;

  /** 실제 funnel을 한 번 태우는 executor — provider 대신 도구 호출 한 건을 재현한다. */
  function funnelExecutor(policyVerdict: "allow" | "deny", toolName = "bash"): AttemptExecutor {
    return async (input) => {
      const policy = {
        check: () => policyVerdict,
        decide: () =>
          policyVerdict === "deny"
            ? { verdict: "deny" as const, layer: "trust-clamp" as const, reason: "테스트" }
            : { verdict: "allow" as const },
      };
      await executeToolCall(
        { id: "call-1", name: toolName, input: { command: "ls" } },
        input,
        signal,
        {
          toolPolicy: policy,
          toolRegistry: { listTools: listKnownTools, executeTool: async () => "ok" },
        } as never,
      );
      return { assistantText: "done" } as never;
    };
  }

  it("정책이 막은 도구를 실제로 잡아낸다", async () => {
    const report = await makePort(funnelExecutor("deny")).inspect({
      prompt: "x",
      sessionKey: SESSION,
    });

    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "bash", reasons: ["scheduled-tool"] }], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("막히지 않으면 빈 목록 — 거짓 경고를 내지 않는다", async () => {
    const report = await makePort(funnelExecutor("allow")).inspect({
      prompt: "x",
      sessionKey: SESSION,
    });

    expect(report).toEqual({ ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("권한 모드가 막은 도구도 잡는다 — 크론엔 승인할 사람이 없다", async () => {
    const executor: AttemptExecutor = async (input) => {
      await executeToolCall(
        { id: "call-1", name: "bash", input: { command: "cat /etc/hosts" } },
        input,
        signal,
        {
          // 정책은 통과시킨다 — 이 케이스가 보는 것은 정책이 아니라 게이트가 돌려준 결과 문자열이다.
          toolPolicy: allowAllPolicy(),
          // bash 게이트는 도구 내부에서 돌아 거부를 hooks 로 알리고 결과 문자열로 돌려준다(`persistent-registry.ts`) — 그 모양을 재현한다.
          toolRegistry: {
            listTools: listKnownTools,
            executeTool: async (_name: string, _input: unknown, _signal: AbortSignal, hooks?: ToolCallHooks) => {
              hooks?.onDenied?.({ layer: "bash-permission", rule: "outside" });
              return "[DENIED by permission mode: 워크스페이스 이탈]";
            },
          },
        } as never,
      );
      return { assistantText: "done" } as never;
    };

    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });

    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "bash", reasons: ["outside-path"] }], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("점검 run은 도구를 실행하지 않겠다고 신고한다 (probeTools)", async () => {
    const { executor, seen } = executorThat([]);

    await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });

    expect(seen[0]?.probeTools).toBe(true);
  });
});

describe("createCronDryRun — 등록되지 않은 도구 보고 (run 20261003_cron-skillrun-warning §5 CS-9~CS-14)", () => {
  /** 프로브 run이 끝나며 "이 환경에 없는 도구"를 알리는 실행기(session-executor가 하는 일의 대역). */
  const reporting = (...calls: Array<readonly string[]>): AttemptExecutor =>
    async (input) => {
      for (const names of calls) input.onProbeUnavailable?.(names);
      return { assistantText: "done" } as never;
    };

  it("CS-9 onProbeUnavailable로 알린 도구가 unavailableTools에 담긴다", async () => {
    const report = await makePort(reporting(["skill_run"])).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: true, blockedTools: [], unavailableTools: ["skill_run"], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("CS-10 아무것도 알리지 않으면 unavailableTools는 빈 배열이다 (undefined 아님 — 필수 필드)", async () => {
    const report = await makePort(reporting()).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: true, blockedTools: [], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("CS-11 같은 도구를 여러 번 알려도 한 번만 담긴다", async () => {
    const report = await makePort(reporting(["skill_run"], ["skill_run"])).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toMatchObject({ ok: true, unavailableTools: ["skill_run"], readsExternalContent: false, writesPersistentLayers: false });
  });

  it("CS-12 막힌 도구와 등록되지 않은 도구는 섞이지 않고 각자 채워진다", async () => {
    const executor: AttemptExecutor = async (input) => {
      input.onToolCall?.("t-0", "bash", {});
      input.onToolDenied?.({ id: "t-0", name: "bash", input: {} }, { layer: "global" });
      input.onToolResult?.("t-0", `${TOOL_POLICY_DENIAL_PREFIX} 읽기 전용]`, true);
      input.onProbeUnavailable?.(["skill_run"]);
      return { assistantText: "done" } as never;
    };
    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "bash", reasons: ["policy"] }], unavailableTools: ["skill_run"], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });

  it("CS-13 점검 자체가 실패하면 ok:false이고 unavailableTools 필드는 없다 (통과로 오해되지 않는다)", async () => {
    const executor: AttemptExecutor = async (input) => {
      input.onProbeUnavailable?.(["skill_run"]);
      throw new Error("provider unavailable");
    };
    const report = await makePort(executor).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: false, reason: "provider unavailable" });
  });

  it("CS-14 완료 로그에 unavailableCount가 실리고 기존 blockedCount는 유지된다", async () => {
    const info = vi.fn();
    const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await makePort(reporting(["skill_run"]), logger).inspect({ prompt: "x", sessionKey: SESSION });
    expect(info).toHaveBeenCalledWith("cron.dry_run.done", {
      blockedCount: 0,
      unavailableCount: 1,
      readsExternalContent: false,
      writesPersistentLayers: false,
    });
  });
});

/**
 * 예약 실행 차단 목록의 변화가 점검에 그대로 반영된다 (명세 PM-02·PM-25, run 20261017_cron-home-write D1).
 * 실제 `TrustClampPolicy` 를 예약 실행 신뢰 좌표로 태운다 — 점검 run 의 좌표는 실제 크론과 같다.
 */
describe("createCronDryRun — 예약 실행 차단 목록 (PM-02·PM-25)", () => {
  const signal = new AbortController().signal;

  it("PM-02 PM-25 DRY-1 집 안 bash·write_file 은 경고하지 않고 skill_create 만 경고한다", async () => {
    const executor: AttemptExecutor = async (input) => {
      const calls = [
        { id: "c1", name: "bash", input: { command: "python3 collect.py" } },
        { id: "c2", name: "write_file", input: { path: "주식/요약.md", content: "x" } },
        { id: "c3", name: "skill_create", input: { name: "digest", description: "d", body: "b" } },
      ];
      for (const call of calls) {
        await executeToolCall(call, input, signal, {
          toolPolicy: new TrustClampPolicy(),
          toolRegistry: { listTools: listKnownTools, executeTool: async () => PROBE_RESULT },
        } as never);
      }
      return { assistantText: "done" } as never;
    };

    const report = await makePort(executor).inspect({ prompt: "news 스킬을 실행할 시간입니다", sessionKey: SESSION });

    expect(report).toEqual({ ok: true, blockedTools: [{ tool: "skill_create", reasons: ["policy"] }], unavailableTools: [], readsExternalContent: false, writesPersistentLayers: false, robotsDisallowed: [], robotsUnchecked: [], approvableSites: [], otherSiteBlocked: false });
  });
});

describe("createCronDryRun — 점검 시간 초과 (T-270 §5 TO-1~TO-6)", () => {
  /** 신호가 끊겨 있으면 제공자처럼 원인 없는 abort 오류를, 아니면 주어진 오류를 던지는 실행기. */
  function failing(err: Error): AttemptExecutor {
    return async (input) => {
      if (input.abortSignal?.aborted) throw new DOMException("Run aborted", "AbortError");
      throw err;
    };
  }
  function portWith(executor: AttemptExecutor, signal: AbortSignal, logger?: unknown) {
    return createCronDryRun({
    robots: async () => "allowed",
      executor: () => executor,
      resolveModel: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
      signal: () => signal,
      ...(logger ? { logger: logger as never } : {}),
    });
  }
  const timedOutSignal = () => {
    const c = new AbortController();
    c.abort(new DOMException("t", "TimeoutError"));
    return c.signal;
  };
  const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

  it("TO-1 제한 시간으로 끊긴 점검은 timedOut:true 를 싣는다", async () => {
    const report = await portWith(failing(new Error("unused")), timedOutSignal()).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: false, reason: "Run aborted", timedOut: true });
  });

  it("TO-2 다른 이유로 끊긴 점검은 시간 초과가 아니다", async () => {
    const c = new AbortController();
    c.abort();
    const report = await portWith(failing(new Error("unused")), c.signal).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report.ok).toBe(false);
    expect(report).not.toHaveProperty("timedOut");
  });

  it("TO-3 신호가 살아 있으면 오류 문장에 timeout 이 있어도 시간 초과가 아니다", async () => {
    const report = await portWith(failing(new Error("request timeout")), new AbortController().signal).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: false, reason: "request timeout" });
  });

  it("TO-4 일반 제공자 오류는 지금 모양 그대로다", async () => {
    const report = await portWith(failing(new Error("provider down")), new AbortController().signal).inspect({ prompt: "x", sessionKey: SESSION });
    expect(report).toEqual({ ok: false, reason: "provider down" });
  });

  it("TO-5 실패 로그는 이벤트 이름이 같고 시간 초과 때만 timedOut 이 붙는다", async () => {
    const timed = logger();
    await portWith(failing(new Error("unused")), timedOutSignal(), timed).inspect({ prompt: "x", sessionKey: SESSION });
    expect(timed.warn).toHaveBeenCalledTimes(1);
    expect(timed.warn).toHaveBeenCalledWith("cron.dry_run.failed", { reason: "Run aborted", timedOut: true });

    const plain = logger();
    await portWith(failing(new Error("provider down")), new AbortController().signal, plain).inspect({ prompt: "x", sessionKey: SESSION });
    expect(plain.warn).toHaveBeenCalledWith("cron.dry_run.failed", { reason: "provider down" });
  });

  it("TO-6 신호를 주입하지 않으면 180초 제한 신호를 만든다", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    try {
      const report = await makePort(async () => ({ assistantText: "done" }) as never).inspect({ prompt: "x", sessionKey: SESSION });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(180_000);
      expect(report.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
