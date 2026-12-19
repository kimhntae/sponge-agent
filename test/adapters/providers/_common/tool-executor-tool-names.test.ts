/**
 * 깔때기(`executeToolCall`)가 결과·거부 사유의 도구 이름 자리표시를 provider 의 이름 규칙으로 채운다 (T-1181 §5 위험 3).
 * 반환값과 `onToolResult` 로 기록되는 값이 같은 채워진 문장이어야 한다 — 기록·화면에 `{{tool:` 가 남지 않는다.
 */
import { describe, expect, it } from "vitest";
import { executeToolCall, listToolsForModel } from "../../../../src/adapters/providers/_common/tool-executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { PolicyDecision, ToolPolicy } from "../../../../src/contracts/security/tool-policy.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

const signal = new AbortController().signal;
const X = (name: string) => `X__${name}`;
const ALLOW: ToolPolicy = { check: () => "allow" };

function policy(decision: PolicyDecision): ToolPolicy {
  return { check: () => (decision.verdict === "allow" ? "allow" : "deny"), decide: () => decision };
}

function recordingInput() {
  const results: unknown[] = [];
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "s",
    attempt: 1,
    provider: "claudecode",
    model: "m",
    history: [], turn: "",
    sessionKey: normalizeStoreSessionKey("project:daily:cli:main"),
    abortSignal: signal,
    onToolResult: (_id, result) => { results.push(result); },
  };
  return { input, results };
}

function registryReturning(run: () => unknown): ToolRegistry {
  return { listTools: listKnownTools, executeTool: async () => run() };
}

const call = { id: "t1", name: "skill_create", input: {} };

describe("executeToolCall — 도구 이름 자리표시 (T-1181)", () => {
  it("① 성공 결과 문자열을 채우고 반환값 = onToolResult 값", async () => {
    const r = recordingInput();
    const out = (await executeToolCall(call, r.input, signal, {
      model: "m",
      toolPolicy: ALLOW,
      toolName: X,
      toolRegistry: registryReturning(() => "exists. Use {{tool:skill_update}} to revise it."),
    })).value;
    expect(out).toBe("exists. Use X__skill_update to revise it.");
    expect(r.results).toEqual([out]);
  });

  it("T-1997 차단 안내의 browser_open 이 모델이 부르는 이름으로 채워진다", async () => {
    const out = (await executeToolCall(call, recordingInput().input, signal, {
      model: "m",
      toolPolicy: ALLOW,
      toolName: X,
      toolRegistry: registryReturning(() => ({ error: "Web fetch failed (429): no", blocked: true, notice: MODEL_COPY.results.blockNotice })),
    })).value;
    expect(JSON.stringify(out)).toContain("X__browser_open");
    expect(JSON.stringify(out)).not.toContain("{{");
  });

  it("① 객체 결과의 문자열 값도 채우고 모양은 그대로", async () => {
    const r = recordingInput();
    const out = (await executeToolCall(call, r.input, signal, {
      model: "m",
      toolPolicy: ALLOW,
      toolName: X,
      toolRegistry: registryReturning(() => ({ ok: true, count: 3, notice: "see {{tool:cron_list}}" })),
    })).value;
    expect(out).toEqual({ ok: true, count: 3, notice: "see X__cron_list" });
    expect(r.results).toEqual([out]);
  });

  it("② 정책 거부 사유를 채운다", async () => {
    const r = recordingInput();
    const out = (await executeToolCall({ id: "t2", name: "bash", input: { command: "rm -rf x" } }, r.input, signal, {
      model: "m",
      toolPolicy: policy({ verdict: "deny", layer: "delete-guard", reason: "cannot via {{tool:bash}} — use {{tool:delete_file}}" }),
      toolName: X,
      toolRegistry: registryReturning(() => "unreached"),
    })).value;
    expect(String(out)).toContain("cannot via X__bash — use X__delete_file");
    expect(String(out)).not.toContain("{{tool:");
    expect(r.results).toEqual([out]);
  });

  it("③ 도구가 throw 한 오류 문장도 채운다", async () => {
    const r = recordingInput();
    const out = (await executeToolCall(call, r.input, signal, {
      model: "m",
      toolPolicy: ALLOW,
      toolName: X,
      toolRegistry: registryReturning(() => {
        throw new Error("{{tool:delete_file}}: target is a directory");
      }),
    })).value;
    expect(out).toBe("[Tool execution error: X__delete_file: target is a directory]");
    expect(r.results).toEqual([out]);
  });

  // T-1219: 모르는 이름은 레지스트리에 닿기 전에 깔때기가 "unknown tool" 로 끝낸다 — 그 문장의 도구 목록도 채운다.
  it("④ 모르는 도구라는 결과의 도구 목록도 채운다 — 레지스트리는 불리지 않는다", async () => {
    const r = recordingInput();
    let ran = false;
    const out = (await executeToolCall({ id: "t3", name: "nope", input: {} }, r.input, signal, {
      model: "m",
      toolPolicy: ALLOW,
      toolName: X,
      toolRegistry: registryReturning(() => {
        ran = true;
        return "ran";
      }),
    })).value;
    expect(out).toContain('unknown tool "nope"');
    expect(out).toContain("X__skill_status");
    expect(out).not.toContain("{{");
    expect(ran).toBe(false);
  });

  it("⑤ toolName 을 넣지 않으면 맨 이름 (API provider)", async () => {
    const r = recordingInput();
    const out = (await executeToolCall(call, r.input, signal, {
      model: "m",
      toolPolicy: ALLOW,
      toolRegistry: registryReturning(() => "Use {{tool:skill_update}} to revise it."),
    })).value;
    expect(out).toBe("Use skill_update to revise it.");
    expect(r.results).toEqual([out]);
  });
});

describe("listToolsForModel", () => {
  const registry: ToolRegistry = {
    listTools: async () => [
      defineTool(
        "edit_file",
        "to replace a whole file use {{tool:write_file}}",
        Type.Object({ path: Type.Optional(Type.String({ description: "like {{tool:read_file}}" })) }), TEST_TOOL_SECURITY
      ),
    ],
    executeTool: async () => "",
  };

  it("기본(맨 이름)은 자리표시 없는 문장과 같다", async () => {
    const [tool] = await listToolsForModel(registry);
    expect(tool?.name).toBe("edit_file");
    expect(tool?.description).toBe("to replace a whole file use write_file");
    expect(JSON.stringify(tool?.inputSchema)).toContain("like read_file");
    expect(JSON.stringify(tool)).not.toContain("{{tool:");
  });

  it("이름 규칙을 주면 설명·스키마를 그 이름으로, 도구 name 은 그대로", async () => {
    const [tool] = await listToolsForModel(registry, X);
    expect(tool?.name).toBe("edit_file");
    expect(tool?.description).toBe("to replace a whole file use X__write_file");
    expect(JSON.stringify(tool?.inputSchema)).toContain("like X__read_file");
  });

  it("레지스트리가 없으면 빈 목록", async () => {
    expect(await listToolsForModel(undefined)).toEqual([]);
  });
});
