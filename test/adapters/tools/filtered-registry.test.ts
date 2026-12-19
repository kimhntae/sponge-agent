/**
 * `FilteredToolRegistry` — 숨긴 도구는 목록에서 빠지고, 이름으로 불러도 안쪽 레지스트리에 닿지 않는다
 * (run 20261019_trust-tool-exposure, §5 W3).
 */
import { describe, expect, it } from "vitest";
import { FilteredToolRegistry } from "../../../src/adapters/tools/filtered-registry.js";
import type { ToolDefinition, ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const signal = () => new AbortController().signal;

function fakeInner(names: readonly string[]) {
  const calls = { executeTool: 0, executeProbe: 0 };
  const defs: ToolDefinition[] = names.map((name) => defineTool(name, `tool ${name}`, Type.Object({}), TEST_TOOL_SECURITY));
  const inner: ToolRegistry = {
    listTools: async () => defs,
    executeTool: async (name) => {
      calls.executeTool += 1;
      return `ran:${name}`;
    },
    executeProbe: async (name) => {
      calls.executeProbe += 1;
      return `probed:${name}`;
    },
  };
  return { inner, calls };
}

describe("FilteredToolRegistry (W3)", () => {
  const NAMES = ["read_file", "secret", "bash"];
  const notSecret = (name: string) => name !== "secret";

  it("ⓐ 숨긴 이름은 목록에서 빠지고 나머지 이름·순서는 안쪽과 같다", async () => {
    const { inner } = fakeInner(NAMES);
    const names = (await new FilteredToolRegistry(inner, notSecret).listTools()).map((t) => t.name);
    expect(names).toEqual(["read_file", "bash"]);
  });

  it("ⓑ 숨긴 이름의 executeTool 은 오류로 끝나고 안쪽 executeTool 호출 수는 0", async () => {
    const { inner, calls } = fakeInner(NAMES);
    const filtered = new FilteredToolRegistry(inner, notSecret);
    await expect(filtered.executeTool("secret", {}, signal())).rejects.toThrow(/not available in this session/);
    expect(calls.executeTool).toBe(0);
  });

  it("ⓒ 숨긴 이름의 executeProbe 도 오류로 끝나고 안쪽 executeProbe 호출 수는 0", async () => {
    const { inner, calls } = fakeInner(NAMES);
    const filtered = new FilteredToolRegistry(inner, notSecret);
    await expect(filtered.executeProbe("secret", {}, signal())).rejects.toThrow(/not available in this session/);
    expect(calls.executeProbe).toBe(0);
  });

  it("ⓓ 노출된 이름의 executeTool·executeProbe 는 안쪽으로 위임한다 (호출 수 1, 결과 동일)", async () => {
    const { inner, calls } = fakeInner(NAMES);
    const filtered = new FilteredToolRegistry(inner, notSecret);
    expect(await filtered.executeTool("bash", {}, signal())).toBe("ran:bash");
    expect(await filtered.executeProbe("read_file", {}, signal())).toBe("probed:read_file");
    expect(calls).toEqual({ executeTool: 1, executeProbe: 1 });
  });

  it("ⓔ 모두 숨기면 목록은 빈 배열", async () => {
    const { inner } = fakeInner(NAMES);
    expect(await new FilteredToolRegistry(inner, () => false).listTools()).toEqual([]);
  });

  it("안쪽에 executeProbe 가 없으면 노출된 이름의 probe 도 실행으로 새지 않고 오류다", async () => {
    const { inner } = fakeInner(NAMES);
    const { executeProbe: _omit, ...withoutProbe } = inner;
    const filtered = new FilteredToolRegistry(withoutProbe, notSecret);
    await expect(filtered.executeProbe("bash", {}, signal())).rejects.toThrow(/has no probe/);
  });
});
