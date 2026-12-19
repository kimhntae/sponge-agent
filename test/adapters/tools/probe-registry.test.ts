import { describe, it, expect, vi } from "vitest";
import { ProbeToolRegistry, PROBE_REAL_RESULT_TOOLS } from "../../../src/adapters/tools/probe-registry.js";
import { PROBE_RESULT } from "../../../src/adapters/tools/probe-result.js";
import type { ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";
import { TOOL_CATALOG } from "../../../src/adapters/tools/catalog.js";

function innerRegistry(): { registry: ToolRegistry; executeTool: ReturnType<typeof vi.fn> } {
  const executeTool = vi.fn(async () => "REAL SIDE EFFECT");
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("bash", "d", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool,
  };
  return { registry, executeTool };
}

describe("ProbeToolRegistry", () => {
  const signal = new AbortController().signal;

  it("도구 목록은 그대로 위임한다 — 모델이 보는 선택지가 실제 run과 같아야 한다", async () => {
    const { registry } = innerRegistry();
    expect((await new ProbeToolRegistry(registry).listTools()).map((t) => t.name)).toEqual(["bash"]);
  });

  it("PD-62 project_distill도 사전 점검에서 실행되지 않는다", async () => {
    const executeTool = vi.fn(async () => "REAL DISTILL");
    const registry: ToolRegistry = {
      listTools: async () => [defineTool("project_distill", "d", Type.Unknown(), TEST_TOOL_SECURITY)],
      executeTool,
    };
    const result = await new ProbeToolRegistry(registry).executeTool("project_distill", {}, signal);
    expect(executeTool).not.toHaveBeenCalled();
    expect(result).toBe(PROBE_RESULT);
  });

  it("실행은 위임하지 않는다 — 이 한 줄이 존재 이유다", async () => {
    const { registry, executeTool } = innerRegistry();

    const result = await new ProbeToolRegistry(registry).executeTool("bash", { command: "rm -rf /tmp/x" }, signal);

    expect(executeTool).not.toHaveBeenCalled();
    expect(result).toBe(PROBE_RESULT);
  });

  it("결과가 이유를 밝힌다 — 모델이 재시도 루프에 빠지지 않도록", () => {
    expect(PROBE_RESULT).toContain("the tool was not actually run");
  });

  it("K1 표식 모양은 그대로다 — 대괄호로 감싼 DRY RUN 표지", () => {
    expect(PROBE_RESULT.startsWith("[DRY RUN:")).toBe(true);
    expect(PROBE_RESULT.endsWith("]")).toBe(true);
  });

  it("K2 T-183 결과가 다시 부르지 말고 쓰기까지 남은 도구를 끝까지 부르라고 말한다", () => {
    expect(PROBE_RESULT).toContain("Do not call this tool again");
    expect(PROBE_RESULT).toContain("including writes");
  });

  describe("executeProbe 지원 (run 20260930_cron-dry-run-skill-run §5 DR-01~03)", () => {
    it("DR-01 안쪽에 executeProbe가 없으면 executeTool을 부르지 않고 표식을 돌려준다 (fail-closed 기본)", async () => {
      const { registry, executeTool } = innerRegistry();
      expect(registry.executeProbe).toBeUndefined();
      await expect(new ProbeToolRegistry(registry).executeTool("x", {}, signal)).resolves.toBe(PROBE_RESULT);
      expect(executeTool).not.toHaveBeenCalled();
    });

    it("DR-02 안쪽에 executeProbe가 있으면 그것을 (이름·입력·신호 그대로) 부르고 executeTool은 부르지 않는다", async () => {
      const executeProbe = vi.fn(async () => "PROBE-CHECKED");
      const executeTool = vi.fn(async () => "REAL");
      const registry: ToolRegistry = { listTools: async () => [], executeTool, executeProbe };
      const input = { a: 1 };

      const result = await new ProbeToolRegistry(registry).executeTool("x", input, signal);

      expect(result).toBe("PROBE-CHECKED");
      expect(executeProbe).toHaveBeenCalledTimes(1);
      expect(executeProbe).toHaveBeenCalledWith("x", input, signal);
      expect(executeTool).not.toHaveBeenCalled();
    });

    it("DR-03 executeProbe가 던져도 안쪽 executeTool은 절대 실행되지 않는다", async () => {
      const executeTool = vi.fn(async () => "REAL");
      const registry: ToolRegistry = {
        listTools: async () => [],
        executeTool,
        executeProbe: async () => {
          throw new Error("probe failed");
        },
      };
      await expect(new ProbeToolRegistry(registry).executeTool("x", {}, signal)).rejects.toThrow("probe failed");
      expect(executeTool).not.toHaveBeenCalled();
    });
  });

  describe("읽기 도구는 실제 결과를 준다 (T-079)", () => {
    const READ_TOOLS = ["read_file", "glob", "grep", "cron_list", "web_search", "web_fetch"];

    it("R1 목록은 정확히 읽기 도구 6종이다", () => {
      expect([...PROBE_REAL_RESULT_TOOLS].sort()).toEqual([...READ_TOOLS].sort());
    });

    it.each(READ_TOOLS)("R3 %s 는 안쪽 executeTool 로 위임되고 반환값이 그대로 온다", async (name) => {
      const { registry, executeTool } = innerRegistry();
      executeTool.mockResolvedValue("REAL READ");
      const input = { path: "a" };
      await expect(new ProbeToolRegistry(registry).executeTool(name, input, signal)).resolves.toBe("REAL READ");
      expect(executeTool).toHaveBeenCalledWith(name, input, signal);
    });

    it.each(["write_file", "edit_file", "bash", "cron_create", "cron_delete", "memory_write"])(
      "R2 %s 는 목록 밖이라 위임 0회, 표식",
      async (name) => {
        const { registry, executeTool } = innerRegistry();
        await expect(new ProbeToolRegistry(registry).executeTool(name, {}, signal)).resolves.toBe(PROBE_RESULT);
        expect(executeTool).not.toHaveBeenCalled();
      },
    );
  });

  describe("T-1571 실제로 도는 목록은 카탈로그의 probeRunsReal 사실에서 나온다", () => {
    const SIX = ["cron_list", "glob", "grep", "read_file", "web_fetch", "web_search"];

    it("T1571 P1 카탈로그에서 probeRunsReal 이 참인 이름 = 읽기 도구 6종", () => {
      const real = TOOL_CATALOG.filter((entry) => entry.security.probeRunsReal).map((entry) => entry.name);
      expect([...real].sort()).toEqual(SIX);
    });

    it("T1571 P2 테스트 사실 기본값은 probeRunsReal 거짓 — 테스트 대역이 실제로 돌지 않는다", () => {
      expect(TEST_TOOL_SECURITY.probeRunsReal).toBe(false);
    });

    it.each(["mcp__srv__read", "unknown_tool"])("T1571 B1 카탈로그 밖 이름 %s 는 위임 0회, 표식", async (name) => {
      const { registry, executeTool } = innerRegistry();
      await expect(new ProbeToolRegistry(registry).executeTool(name, {}, signal)).resolves.toBe(PROBE_RESULT);
      expect(executeTool).not.toHaveBeenCalled();
    });

    it("T1571 B2 안쪽이 probeRunsReal 참인 카탈로그 밖 정의를 광고해도 실행하지 않는다 — 판정 원천은 카탈로그", async () => {
      const executeTool = vi.fn(async () => "REAL");
      const registry: ToolRegistry = {
        listTools: async () => [defineTool("fake_reader", "d", Type.Unknown(), { ...TEST_TOOL_SECURITY, probeRunsReal: true })],
        executeTool,
      };
      const probe = new ProbeToolRegistry(registry);
      await probe.listTools();
      await expect(probe.executeTool("fake_reader", {}, signal)).resolves.toBe(PROBE_RESULT);
      expect(executeTool).not.toHaveBeenCalled();
    });
  });
});
