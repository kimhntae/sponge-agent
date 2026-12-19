import { describe, it, expect, vi } from "vitest";
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";
import type { ToolDefinition, ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRegistry(tools: ToolDefinition[]): ToolRegistry {
  return {
    listTools: vi.fn().mockResolvedValue(tools),
    executeTool: vi.fn().mockResolvedValue("executed"),
  };
}

function toolDef(name: string): ToolDefinition {
  return defineTool(name, `tool ${name}`, Type.Unknown(), TEST_TOOL_SECURITY);
}

const signal = new AbortController().signal;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("CompositeToolRegistry", () => {
  describe("listTools()", () => {
    it("모든 registry의 도구 합침", async () => {
      const regA = makeRegistry([toolDef("bash"), toolDef("git")]);
      const regB = makeRegistry([toolDef("mcp/read"), toolDef("mcp/write")]);
      const composite = new CompositeToolRegistry([regA, regB]);

      const tools = await composite.listTools();
      expect(tools).toHaveLength(4);
      expect(tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["bash", "git", "mcp/read", "mcp/write"]),
      );
    });

    it("C10 이름 충돌은 조용히 버리지 않고 throw — 충돌한 도구 이름이 오류에 있다", async () => {
      const regA = makeRegistry([toolDef("bash")]);
      const regB = makeRegistry([toolDef("bash")]); // same name
      const composite = new CompositeToolRegistry([regA, regB]);

      await expect(composite.listTools()).rejects.toThrow(/"bash".*two registries/);
    });

    it("registry 없으면 빈 배열 반환", async () => {
      const composite = new CompositeToolRegistry([]);
      const tools = await composite.listTools();
      expect(tools).toHaveLength(0);
    });

    it("모든 registry가 비어있으면 빈 배열 반환", async () => {
      const composite = new CompositeToolRegistry([makeRegistry([]), makeRegistry([])]);
      const tools = await composite.listTools();
      expect(tools).toHaveLength(0);
    });
  });

  describe("executeTool()", () => {
    it("올바른 registry로 라우팅", async () => {
      const regA = makeRegistry([toolDef("bash")]);
      const regB = makeRegistry([toolDef("mcp/read")]);
      const composite = new CompositeToolRegistry([regA, regB]);

      await composite.listTools(); // populate index
      await composite.executeTool("bash", { command: "ls" }, signal);

      expect(regA.executeTool).toHaveBeenCalledWith("bash", { command: "ls" }, signal);
      expect(regB.executeTool).not.toHaveBeenCalled();
    });

    it("두 번째 registry의 도구로 라우팅", async () => {
      const regA = makeRegistry([toolDef("bash")]);
      const regB = makeRegistry([toolDef("mcp/read")]);
      const composite = new CompositeToolRegistry([regA, regB]);

      await composite.listTools();
      await composite.executeTool("mcp/read", {}, signal);

      expect(regB.executeTool).toHaveBeenCalledOnce();
      expect(regA.executeTool).not.toHaveBeenCalled();
    });

    it("C10 이름 충돌이면 이후 호출도 모두 같은 오류 — 어느 하위도 실행되지 않는다", async () => {
      const regA = makeRegistry([toolDef("bash")]);
      const regB = makeRegistry([toolDef("bash")]);
      const composite = new CompositeToolRegistry([regA, regB]);

      await expect(composite.listTools()).rejects.toThrow(/"bash"/);
      await expect(composite.executeTool("bash", {}, signal)).rejects.toThrow(/"bash".*two registries/);
      await expect(composite.executeProbe("bash", {}, signal)).rejects.toThrow(/"bash".*two registries/);
      await expect(composite.listTools()).rejects.toThrow(/"bash".*two registries/);

      expect(regA.executeTool).not.toHaveBeenCalled();
      expect(regB.executeTool).not.toHaveBeenCalled();
    });

    it("C10 동시에 처음 불러도 하위 listTools 는 한 번만 — 이후 listTools 도 다시 모으지 않는다", async () => {
      const executeProbe = vi.fn().mockResolvedValue("P");
      const regA: ToolRegistry = { ...makeRegistry([toolDef("bash")]), executeProbe };
      const regB = makeRegistry([toolDef("git")]);
      const composite = new CompositeToolRegistry([regA, regB]);

      const [first, , , second] = await Promise.all([
        composite.listTools(),
        composite.executeTool("git", {}, signal),
        composite.executeProbe("bash", {}, signal),
        composite.listTools(),
      ]);
      const third = await composite.listTools();

      expect(regA.listTools).toHaveBeenCalledTimes(1);
      expect(regB.listTools).toHaveBeenCalledTimes(1);
      expect(first.map((t) => t.name)).toEqual(["bash", "git"]);
      expect(second).toEqual(first);
      expect(third).toEqual(first);
    });

    it("알 수 없는 도구 이름 → throw", async () => {
      const composite = new CompositeToolRegistry([makeRegistry([toolDef("bash")])]);
      await composite.listTools();

      await expect(composite.executeTool("nonexistent", {}, signal)).rejects.toThrow();
    });

    it("listTools를 먼저 호출하지 않으면 인덱스 지연 생성", async () => {
      const regA = makeRegistry([toolDef("bash")]);
      const composite = new CompositeToolRegistry([regA]);

      // Do NOT call listTools() first
      await composite.executeTool("bash", {}, signal);
      expect(regA.executeTool).toHaveBeenCalledOnce();
    });
  });

  describe("executeProbe (run 20260930_cron-dry-run-skill-run §5 DR-04~07)", () => {
    function makeProbeSetup() {
      const executeProbe = vi.fn().mockResolvedValue("PROBE-A");
      const a: ToolRegistry = { ...makeRegistry([toolDef("foo")]), executeProbe };
      const b = makeRegistry([toolDef("bar")]);
      return { a, b, executeProbe, composite: new CompositeToolRegistry([a, b]) };
    }

    it("DR-04 executeProbe를 구현한 소유 레지스트리로 전달하고 executeTool은 부르지 않는다", async () => {
      const { a, b, executeProbe, composite } = makeProbeSetup();
      const result = await composite.executeProbe("foo", { x: 1 }, signal);
      expect(result).toBe("PROBE-A");
      expect(executeProbe).toHaveBeenCalledWith("foo", { x: 1 }, signal);
      expect(a.executeTool).not.toHaveBeenCalled();
      expect(b.executeTool).not.toHaveBeenCalled();
    });

    it("DR-05 구현하지 않은 소유 레지스트리는 실행 없이 프로브 표식을 돌려준다", async () => {
      const { b, composite } = makeProbeSetup();
      await expect(composite.executeProbe("bar", {}, signal)).resolves.toBe(PROBE_RESULT);
      expect(b.executeTool).not.toHaveBeenCalled();
    });

    it("DR-06 알 수 없는 도구는 executeTool과 같은 오류이고 어느 하위도 실행되지 않는다", async () => {
      const { a, b, composite } = makeProbeSetup();
      await expect(composite.executeProbe("nope", {}, signal)).rejects.toThrow(/no registry found for tool "nope"/);
      await expect(composite.executeTool("nope", {}, signal)).rejects.toThrow(/no registry found for tool "nope"/);
      expect(a.executeTool).not.toHaveBeenCalled();
      expect(b.executeTool).not.toHaveBeenCalled();
    });

    it("DR-07 프로브가 아닌 executeTool 위임은 그대로다 (회귀)", async () => {
      const { a, composite } = makeProbeSetup();
      await expect(composite.executeTool("foo", {}, signal)).resolves.toBe("executed");
      expect(a.executeTool).toHaveBeenCalledTimes(1);
    });
  });
});
