/**
 * `Tool` 단위를 받는 합성 레지스트리 (T-1516 design §3 D6) — 도구는 자기 이름을 보지 않고, 이름 → 도구 색인은 합성 한 곳이다.
 * 레지스트리를 받는 기존 계약은 `composite.test.ts` 가 그대로 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { CompositeToolRegistry, registryOfTool } from "../../../src/adapters/tools/composite.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import type { Tool, ToolCallHooks, ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const signal = new AbortController().signal;

function tool(name: string, withProbe = false): Tool & { execute: ReturnType<typeof vi.fn> } {
  return {
    definition: defineTool(name, `tool ${name}`, Type.Unknown(), TEST_TOOL_SECURITY),
    execute: vi.fn().mockResolvedValue(`ran ${name}`),
    ...(withProbe ? { executeProbe: vi.fn().mockResolvedValue(`probed ${name}`) } : {}),
  };
}

describe("T1516 CompositeToolRegistry — Tool 단위", () => {
  it("T1516 K1 목록 순서 = 넘긴 순서, 정의는 그대로", async () => {
    const tools = [tool("b"), tool("a"), tool("c")];
    const listed = await new CompositeToolRegistry(tools).listTools();
    expect(listed.map((d) => d.name)).toEqual(["b", "a", "c"]);
    expect(listed[0]).toBe(tools[0]!.definition);
  });

  it("T1516 K2 모르는 이름은 throw 하고 어느 도구도 실행되지 않는다", async () => {
    const a = tool("a");
    const composite = new CompositeToolRegistry([a]);
    await expect(composite.executeTool("nope", {}, signal)).rejects.toThrow(/unknown tool "nope"/);
    await expect(composite.executeProbe("nope", {}, signal)).rejects.toThrow(/no registry found for tool "nope"/);
    expect(a.execute).not.toHaveBeenCalled();
  });

  it("T1516 K3 executeProbe 가 있는 도구만 위임, 없으면 실행 없이 표식", async () => {
    const withProbe = tool("p", true);
    const without = tool("q");
    const composite = new CompositeToolRegistry([withProbe, without]);
    await expect(composite.executeProbe("p", { x: 1 }, signal)).resolves.toBe("probed p");
    expect(withProbe.executeProbe).toHaveBeenCalledWith({ x: 1 }, signal);
    expect(withProbe.execute).not.toHaveBeenCalled();
    await expect(composite.executeProbe("q", {}, signal)).resolves.toBe(PROBE_RESULT);
    expect(without.execute).not.toHaveBeenCalled();
  });

  it("T1516 K4 입력·signal·hooks 가 같은 객체로 도구에 간다 (hooks 없으면 인자도 없다)", async () => {
    const a = tool("a", true);
    const hooks: ToolCallHooks = { onDenied: () => undefined };
    const input = { k: 1 };
    const composite = new CompositeToolRegistry([a]);
    await composite.executeTool("a", input, signal, hooks);
    expect(a.execute).toHaveBeenLastCalledWith(input, signal, hooks);
    await composite.executeTool("a", input, signal);
    expect(a.execute.mock.calls[1]).toEqual([input, signal]);
    await composite.executeProbe("a", input, signal, hooks);
    expect(a.executeProbe).toHaveBeenLastCalledWith(input, signal, hooks);
  });

  it("T1516 K5 같은 이름 두 Tool → 모든 호출이 같은 오류", async () => {
    const composite = new CompositeToolRegistry([tool("a"), tool("a")]);
    await expect(composite.listTools()).rejects.toThrow(/"a".*two registries/);
    await expect(composite.executeTool("a", {}, signal)).rejects.toThrow(/"a".*two registries/);
  });

  it("T1516 K6 Tool 과 레지스트리를 섞어 받는다", async () => {
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("r", "r", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool: vi.fn().mockResolvedValue("from registry"),
    };
    const composite = new CompositeToolRegistry([tool("t"), registry]);
    expect((await composite.listTools()).map((d) => d.name)).toEqual(["t", "r"]);
    await expect(composite.executeTool("r", {}, signal)).resolves.toBe("from registry");
    await expect(composite.executeTool("t", {}, signal)).resolves.toBe("ran t");
  });

  it("T1516 K7 registryOfTool — executeProbe 는 도구에 있을 때만 있다", () => {
    expect(registryOfTool(tool("a")).executeProbe).toBeUndefined();
    expect(registryOfTool(tool("b", true)).executeProbe).toBeTypeOf("function");
  });
});
