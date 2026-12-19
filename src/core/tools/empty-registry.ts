import type { ToolRegistry } from "../../contracts/tools/registry.js";

/**
 * Empty registry for paths where tool execution must be blocked.
 *
 * Three places share this intent: tool-less one-shot LLM calls for compaction summaries and
 * project distillation, and MCP requests with no session registry (degraded passthrough). Rejecting
 * the latter with 4xx would corrupt the `claude` CLI's global `mcp-needs-auth-cache.json`, so these
 * requests pass with "zero tools" instead. With no tools to run, fail-closed behavior is the same.
 */
export function emptyToolRegistry(): ToolRegistry {
  return {
    listTools: async () => [],
    executeTool: async () => {
      throw new Error("tool execution is disabled for this session");
    },
  };
}
