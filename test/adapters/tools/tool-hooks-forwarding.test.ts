/**
 * 레지스트리 래퍼는 호출 단위 hooks 를 **같은 객체 그대로** 안쪽에 넘긴다 — 하나라도 빠지면 그 경로의 거부가
 * 사전 점검에 조용히 닿지 않는다. run 20261025_cron-check-bash-gate §5 CB-20·CB-21·CB-22 (D2).
 */
import { describe, expect, it, vi } from "vitest";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";
import { FilteredToolRegistry } from "../../../src/adapters/tools/filtered-registry.js";
import { ProbeToolRegistry, PROBE_REAL_RESULT_TOOLS } from "../../../src/adapters/tools/probe-registry.js";
import type { ToolCallHooks, ToolDenial, ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const signal = new AbortController().signal;
const DENIAL: ToolDenial = { layer: "bash-permission", rule: "write-instruction" };

/** 안쪽 레지스트리 — 받은 hooks 로 거부를 한 번 알리고, 받은 인자를 기록한다. */
function inner(names: string[]) {
  const executeTool = vi.fn(async (_n: string, _i: unknown, _s: AbortSignal, hooks?: ToolCallHooks) => {
    hooks?.onDenied?.(DENIAL);
    return "tool";
  });
  const executeProbe = vi.fn(async (_n: string, _i: unknown, _s: AbortSignal, hooks?: ToolCallHooks) => {
    hooks?.onDenied?.(DENIAL);
    return "probe";
  });
  const registry: ToolRegistry = {
    listTools: async () => names.map((name) => defineTool(name, "", Type.Unknown(), TEST_TOOL_SECURITY)),
    executeTool,
    executeProbe,
  };
  return { registry, executeTool, executeProbe };
}

function outerHooks() {
  const seen: ToolDenial[] = [];
  const hooks: ToolCallHooks = { onDenied: (d) => seen.push(d) };
  return { hooks, seen };
}

describe("래퍼의 hooks 전달 (CB-20~CB-22)", () => {
  it("CB-20 CompositeToolRegistry — executeTool·executeProbe 모두 같은 hooks 객체를 4번째 인자로", async () => {
    const a = inner(["bash"]);
    const composite = new CompositeToolRegistry([a.registry]);
    const { hooks, seen } = outerHooks();
    await composite.executeTool("bash", { command: "x" }, signal, hooks);
    await composite.executeProbe("bash", { command: "x" }, signal, hooks);
    expect(a.executeTool.mock.calls[0]![3]).toBe(hooks);
    expect(a.executeProbe.mock.calls[0]![3]).toBe(hooks);
    expect(seen).toEqual([DENIAL, DENIAL]);
  });

  it("CB-21 FilteredToolRegistry — executeTool·executeProbe 모두 같은 hooks 객체를 4번째 인자로", async () => {
    const a = inner(["bash"]);
    const filtered = new FilteredToolRegistry(a.registry, () => true);
    const { hooks, seen } = outerHooks();
    await filtered.executeTool("bash", { command: "x" }, signal, hooks);
    await filtered.executeProbe("bash", { command: "x" }, signal, hooks);
    expect(a.executeTool.mock.calls[0]![3]).toBe(hooks);
    expect(a.executeProbe.mock.calls[0]![3]).toBe(hooks);
    expect(seen).toEqual([DENIAL, DENIAL]);
  });

  it("CB-22 ProbeToolRegistry — 실제 결과 도구 경로(executeTool)와 안쪽 executeProbe 경로 모두 같은 hooks", async () => {
    const readTool = [...PROBE_REAL_RESULT_TOOLS][0]!;
    const a = inner(["bash", readTool]);
    const probe = new ProbeToolRegistry(a.registry);
    const { hooks, seen } = outerHooks();

    expect(await probe.executeTool(readTool, {}, signal, hooks)).toBe("tool");
    expect(a.executeTool.mock.calls[0]![3]).toBe(hooks);

    expect(await probe.executeTool("bash", { command: "x" }, signal, hooks)).toBe("probe");
    expect(a.executeProbe.mock.calls[0]![3]).toBe(hooks);

    expect(seen).toEqual([DENIAL, DENIAL]);
  });

  it("CB-22b hooks 없이 부르면 안쪽도 세 인자만 받는다 — 기존 호출 모양 불변", async () => {
    const a = inner(["bash"]);
    const chain = new ProbeToolRegistry(new FilteredToolRegistry(new CompositeToolRegistry([a.registry]), () => true));
    await chain.executeTool("bash", { command: "x" }, signal);
    expect(a.executeProbe.mock.calls[0]).toHaveLength(3);
  });

  it("CB-22c 세 래퍼를 겹쳐도 바깥 hooks 가 안쪽까지 그대로 닿는다", async () => {
    const a = inner(["bash"]);
    const chain = new ProbeToolRegistry(new FilteredToolRegistry(new CompositeToolRegistry([a.registry]), () => true));
    const { hooks, seen } = outerHooks();
    await chain.executeTool("bash", { command: "x" }, signal, hooks);
    expect(a.executeProbe.mock.calls[0]![3]).toBe(hooks);
    expect(seen).toEqual([DENIAL]);
  });
});
