/**
 * adapters/tools/filtered-registry.ts
 *
 * A registry decorator that hides tools the session may not use: hidden names are absent from the
 * list, and calling one by name fails instead of reaching the inner registry.
 *
 * ## Why it exists
 *
 * The policy engine is the first line: it denies a tool call before execution. Showing the model a
 * tool it cannot use still costs a call-and-reject round trip, and in an assembly whose policy chain is
 * not wired it would be the only line. So the session executor also hides what the policy denies —
 * but it must hide **exactly** that. Until 2026-10-19 the executor kept its own per-tool trust literals,
 * a second copy of the policy table that had drifted both ways. Now the predicate is derived from the
 * table (`isDeniedByTrustClamp`) and this class only applies it.
 *
 * ## Why hidden names fail on call
 *
 * Hiding from the list alone would let a caller that already knows the name (a cached tool list, an
 * MCP client) execute it. Failing closed here keeps "hidden" meaning "not callable" even when the policy
 * chain in front is absent.
 *
 * `executeProbe` follows the same rule. The pre-check of `cron_create` deliberately receives the
 * **unfiltered** registry (it must see what the policy would deny, or nothing looks blocked and the check
 * passes falsely), so a probe arriving here for a hidden name is a caller error, not the check's path.
 */
import type { ToolCallHooks, ToolDefinition, ToolRegistry } from "../../contracts/tools/registry.js";
import { hookArgs } from "./hook-args.js";

export class FilteredToolRegistry implements ToolRegistry {
  constructor(
    private readonly inner: ToolRegistry,
    private readonly isExposed: (toolName: string) => boolean,
  ) {}

  async listTools(): Promise<ToolDefinition[]> {
    const tools = await this.inner.listTools();
    return tools.filter((tool) => this.isExposed(tool.name));
  }

  async executeTool(name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    if (!this.isExposed(name)) throw new Error(`FilteredToolRegistry: tool "${name}" is not available in this session`);
    return this.inner.executeTool(name, input, signal, ...hookArgs(hooks));
  }

  async executeProbe(name: string, input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    if (!this.isExposed(name)) throw new Error(`FilteredToolRegistry: tool "${name}" is not available in this session`);
    if (!this.inner.executeProbe) throw new Error(`FilteredToolRegistry: tool "${name}" has no probe`);
    return this.inner.executeProbe(name, input, signal, ...hookArgs(hooks));
  }
}
