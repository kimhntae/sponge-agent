/**
 * 실행기의 거부 구조 콜백(`onToolDenied`) — 정책 거부·승인 실패·레지스트리 안 거부가 모두 같은 콜백으로,
 * `onToolResult` 앞에 정확히 한 번 온다. 거부 문장은 그대로다.
 * run 20261025_cron-check-bash-gate §5 CB-30~CB-35 (D2).
 */
import { describe, expect, it, vi } from "vitest";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { PolicyDecision, ToolPolicy } from "../../../../src/contracts/security/tool-policy.js";
import type { ToolCallHooks, ToolDenial, ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";

const signal = new AbortController().signal;

function policy(decision: PolicyDecision): ToolPolicy {
  return { check: () => (decision.verdict === "allow" ? "allow" : "deny"), decide: () => decision };
}

/** 콜백 호출 순서를 한 배열에 남기는 실행 입력. */
function recordingInput(overrides: Partial<AttemptInput> = {}) {
  const order: string[] = [];
  const denials: Array<{ call: { id: string; name: string; input: unknown }; denial: ToolDenial }> = [];
  const results: unknown[] = [];
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "s",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [], turn: "",
    sessionKey: normalizeStoreSessionKey("project:daily:cron:dry-run"),
    abortSignal: signal,
    workingDir: "/h/.sponge/projects/daily",
    onToolCall: (id) => order.push(`call:${id}`),
    onToolDenied: (call, denial) => {
      order.push(`denied:${call.id}`);
      denials.push({ call, denial });
    },
    onToolResult: (id, result) => {
      order.push(`result:${id}`);
      results.push(result);
    },
    ...overrides,
  };
  return { input, order, denials, results };
}

function registry(run: (hooks: ToolCallHooks | undefined) => unknown = () => "ok") {
  const executeTool = vi.fn(async (_n: string, _i: unknown, _s: AbortSignal, hooks?: ToolCallHooks) => run(hooks));
  const reg: ToolRegistry = { listTools: listKnownTools, executeTool };
  return { reg, executeTool };
}

const writeCall = { id: "t1", name: "write_file", input: { path: "/h/.sponge/projects/daily/PROJECT.md", content: "x" } };

describe("executeToolCall — onToolDenied (CB-30~CB-35)", () => {
  it("PM-25 CB-30 정책 path-boundary/write-instruction 거부 — onToolDenied 1회가 onToolResult 앞, 문장·로그 불변", async () => {
    const logger = new InMemoryStructuredLogger();
    const r = recordingInput();
    const { reg, executeTool } = registry();
    const out = (await executeToolCall(writeCall, r.input, signal, {
      model: "m",
      logger,
      toolPolicy: policy({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.instructionWrite, rule: "write-instruction" }),
      toolRegistry: reg,
    })).value;
    expect(r.order).toEqual(["call:t1", "denied:t1", "result:t1"]);
    expect(r.denials).toEqual([{ call: writeCall, denial: { layer: "path-boundary", rule: "write-instruction" } }]);
    expect(String(out).startsWith("[DENIED by tool policy:")).toBe(true);
    expect(String(out)).toContain(APPROVAL_DENY_REASON.instructionWrite);
    expect(r.results).toEqual([out]);
    expect(executeTool).not.toHaveBeenCalled();
    expect(logger.snapshot().filter((e) => e.event === "tool.policy.denied")).toHaveLength(1);
  });

  it("CB-31 정책 trust-clamp 거부 — {layer:trust-clamp}, rule 키 없음", async () => {
    const r = recordingInput();
    await executeToolCall({ id: "t2", name: "cron_create", input: {} }, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "deny", layer: "trust-clamp", reason: "not in scheduled runs" }),
      toolRegistry: registry().reg,
    });
    expect(r.denials.map((d) => d.denial)).toEqual([{ layer: "trust-clamp" }]);
    expect("rule" in r.denials[0]!.denial).toBe(false);
    expect(r.order).toEqual(["call:t2", "denied:t2", "result:t2"]);
  });

  it("CB-32 정책 ask → 승인 함수 없음(unavailable) — onToolDenied 1회 rule outside, 문장 불변", async () => {
    const r = recordingInput();
    const { reg, executeTool } = registry();
    const readCall = { id: "t3", name: "read_file", input: { path: "/o/x" } };
    const out = (await executeToolCall(readCall, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "ask", paths: [{ path: "/o/x", mode: "read" }] }),
      toolRegistry: reg,
    })).value;
    expect(r.denials).toEqual([{ call: readCall, denial: { layer: "path-boundary", rule: "outside" } }]);
    expect(String(out)).toContain(APPROVAL_DENY_REASON.unavailable);
    expect(r.order).toEqual(["call:t3", "denied:t3", "result:t3"]);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("CB-33 레지스트리 안 거부(bash 흉내) — hooks.onDenied 가 그 호출의 id·이름·입력으로 1회, 이어서 onToolResult 1회", async () => {
    const r = recordingInput();
    const sentence = "[DENIED by permission mode: nope]";
    const { reg } = registry((hooks) => {
      hooks?.onDenied?.({ layer: "bash-permission", rule: "write-instruction" });
      return sentence;
    });
    const bashCall = { id: "t4", name: "bash", input: { command: "echo hi >> PROJECT.md" } };
    const out = (await executeToolCall(bashCall, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "allow" }),
      toolRegistry: reg,
    })).value;
    expect(r.denials).toEqual([{ call: bashCall, denial: { layer: "bash-permission", rule: "write-instruction" } }]);
    expect(r.order).toEqual(["call:t4", "denied:t4", "result:t4"]);
    expect(out).toBe(sentence);
  });

  it("CB-34 허용된 호출 — onToolDenied 0회", async () => {
    const r = recordingInput();
    await executeToolCall({ id: "t5", name: "bash", input: { command: "ls" } }, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "allow" }),
      toolRegistry: registry().reg,
    });
    expect(r.denials).toEqual([]);
    expect(r.order).toEqual(["call:t5", "result:t5"]);
  });

  it("CB-35 onToolDenied 없는 실행 입력 — 거부·허용 모두 예외 없이 기존 결과, 레지스트리는 세 인자로 불린다", async () => {
    const r = recordingInput({ onToolDenied: undefined });
    const denyOut = (await executeToolCall(writeCall, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "deny", layer: "path-boundary", reason: APPROVAL_DENY_REASON.instructionWrite, rule: "write-instruction" }),
      toolRegistry: registry().reg,
    })).value;
    expect(String(denyOut)).toContain(APPROVAL_DENY_REASON.instructionWrite);

    const { reg, executeTool } = registry((hooks) => {
      hooks?.onDenied?.({ layer: "bash-permission" });
      return "[DENIED by permission mode: nope]";
    });
    const out = (await executeToolCall({ id: "t6", name: "bash", input: { command: "x" } }, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "allow" }),
      toolRegistry: reg,
    })).value;
    expect(out).toBe("[DENIED by permission mode: nope]");
    expect(executeTool.mock.calls[0]).toHaveLength(3);
  });
});
