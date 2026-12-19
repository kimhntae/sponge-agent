/**
 * 도구 단위(`Tool`)를 테스트에서 레지스트리로 부르는 모양 (T-1516).
 *
 * 도구 하나짜리 레지스트리 클래스가 `Tool` 로 내려가기 전에는 그 클래스들의 `executeTool(name, input)` 이 `signal` 을 받지 않아
 * 많은 테스트가 두 인자로 불렀다. 운영 계약(`ToolRegistry`)은 `signal` 을 요구하므로 운영 코드를 넓히지 않고, 테스트가 부르던
 * 모양을 여기서 지킨다 — 합성은 운영과 같은 `CompositeToolRegistry` 이고, 빠진 `signal` 만 끝나지 않는 것으로 채운다.
 */
import { CompositeToolRegistry, registryOfTool, type ToolSource } from "../../src/adapters/tools/composite.js";
import { PROBE_RESULT } from "../../src/adapters/tools/probe-result.js";
import type { Tool, ToolCallHooks, ToolDefinition, ToolRegistry } from "../../src/contracts/tools/registry.js";

export type TestToolRegistry = ToolRegistry & {
  executeTool(name: string, input: unknown, signal?: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
  executeProbe(name: string, input: unknown, signal?: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
  listTools(): Promise<ToolDefinition[]>;
};

/** 도구 하나 — `executeProbe` 는 도구가 구현했을 때만 있다(운영의 `registryOfTool` 과 같은 규칙). */
export type SingleToolTestRegistry = Omit<TestToolRegistry, "executeProbe"> & {
  executeProbe?(name: string, input: unknown, signal?: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
};

export function registryOfToolForTest(tool: Tool): SingleToolTestRegistry {
  const inner = registryOfTool(tool);
  const live = (): AbortSignal => new AbortController().signal;
  const probe = inner.executeProbe?.bind(inner);
  return {
    listTools: () => inner.listTools(),
    executeTool: (name, input, signal, hooks) => inner.executeTool(name, input, signal ?? live(), ...(hooks ? [hooks] : [])),
    ...(probe
      ? { executeProbe: (name: string, input: unknown, signal?: AbortSignal, hooks?: ToolCallHooks) => probe(name, input, signal ?? live(), ...(hooks ? [hooks] : [])) }
      : {}),
  };
}

/**
 * 꺼질 수 있는 도구(`web_fetch`·`web_search`)의 옛 레지스트리 모양 — 목록은 조립이 쓰는 목록 규칙(`listed`, 꺼지면 빈 목록)을 따르고,
 * 실행은 꺼져 있어도 그 도구가 받아 자기 문장(비활성·사용 불가)으로 답한다. 다른 이름은 `unknown tool` 로 던진다.
 * 운영에서 꺼진 도구는 목록에 없어 깔때기가 먼저 거절하므로, 이 모양은 도구 본문의 그 문장을 직접 보는 테스트용이다.
 */
export function listedToolForTest(listed: readonly Tool[], tool: Tool): TestToolRegistry {
  const live = (): AbortSignal => new AbortController().signal;
  // Dispatch without an `await` of its own, so a call reaches the tool body in the same tick the old class did
  // (tests that count microtask ticks before the body's first await keep their count).
  const unknown = (name: string): Promise<never> => Promise.reject(new Error(`unknown tool "${name}"`));
  return {
    listTools: async () => listed.map((entry) => entry.definition),
    executeTool: (name, input, signal, hooks) =>
      name === tool.definition.name ? tool.execute(input, signal ?? live(), ...(hooks ? [hooks] : [])) : unknown(name),
    executeProbe: (name, input, signal, hooks) => {
      if (name !== tool.definition.name) return unknown(name);
      return tool.executeProbe ? tool.executeProbe(input, signal ?? live(), ...(hooks ? [hooks] : [])) : Promise.resolve(PROBE_RESULT);
    },
  };
}

export function toolRegistryForTest(sources: readonly ToolSource[]): TestToolRegistry {
  const composite = new CompositeToolRegistry(sources);
  const live = (): AbortSignal => new AbortController().signal;
  return {
    listTools: () => composite.listTools(),
    executeTool: (name, input, signal, hooks) => composite.executeTool(name, input, signal ?? live(), ...(hooks ? [hooks] : [])),
    executeProbe: (name, input, signal, hooks) => composite.executeProbe(name, input, signal ?? live(), ...(hooks ? [hooks] : [])),
  };
}
