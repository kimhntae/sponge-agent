/**
 * adapters/tools/probe-registry.ts
 *
 * A registry decorator that exposes the tool list as is, but **does not execute** tools
 * (except the read-only tools in `PROBE_REAL_RESULT_TOOLS`).
 *
 * ## Why it is needed
 *
 * The `cron_create` pre-check runs the scheduled instruction once to see whether policy blocks it.
 * If that run used the real registry, **the instruction would actually execute the moment it is
 * registered**: web calls go out, files are read, and approved skill commands run.
 * The user only meant to schedule it, yet a side effect happens once.
 *
 * Policy decisions happen **before** delegation to the registry (`_common/tool-executor.ts`:
 * a denial returns before `executeTool` is called), so blocking execution alone still
 * achieves the purpose of the check.
 *
 * ## Why the list is kept as is
 *
 * Replacing the list with an empty one would make the model never call a tool, so **nothing would
 * appear blocked** — the easiest way for a check to pass falsely. The model keeps choosing tools as
 * usual, and only whether that choice passes policy is checked.
 *
 * ⚠️ The result is fake, so the model's later choices may differ from what happens at the actual firing time.
 * This is why the check states that it is **not a firm guarantee** (requirement G7).
 */
import type { ToolCallHooks, ToolDefinition, ToolRegistry } from "../../contracts/tools/registry.js";
import { TOOL_CATALOG } from "./catalog.js";
import { hookArgs } from "./hook-args.js";
import { PROBE_RESULT } from "./probe-result.js";

/**
 * Read-only tools whose real result the pre-check returns. The user opts into the check at
 * registration, and an instruction that reads a file or web page to pick its next tool would
 * otherwise pass falsely (T-079). Derived from the catalog's `probeRunsReal` fact (T-1571; a hand list
 * until then), so the answer lives on each tool's definition. Only catalog entries count: a name outside
 * the catalog (an MCP tool) is never executed, whatever its definition claims, so a new tool is safe by
 * default. Policy denial happens before delegation, so PM-25 reads are still refused.
 */
export const PROBE_REAL_RESULT_TOOLS: ReadonlySet<string> = new Set(
  TOOL_CATALOG.filter((entry) => entry.security.probeRunsReal).map((entry) => entry.name),
);

export class ProbeToolRegistry implements ToolRegistry {
  constructor(private readonly inner: ToolRegistry) {}

  /** The list is delegated: the model's choices must match the real run for the check to be meaningful. */
  async listTools(): Promise<ToolDefinition[]> {
    return this.inner.listTools();
  }

  /**
   * **`executeTool` is not delegated, except for `PROBE_REAL_RESULT_TOOLS`** (read-only tools).
   * This is the reason this class exists.
   *
   * If the inner registry **implements `executeProbe`**, that is called instead. Such a tool has
   * declared that it only inspects without side effects (`bash`: decides the path gate and skips the
   * shell run). An inner registry or tool that does not implement
   * it still returns only the marker as before, so **the default is no execution**. A new tool that
   * forgets to implement it still does not leak into execution.
   */
  async executeTool(name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    if (PROBE_REAL_RESULT_TOOLS.has(name)) return this.inner.executeTool(name, input, signal, ...hookArgs(hooks));
    return this.inner.executeProbe ? this.inner.executeProbe(name, input, signal, ...hookArgs(hooks)) : PROBE_RESULT;
  }
}
