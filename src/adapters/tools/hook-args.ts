/**
 * adapters/tools/hook-args.ts
 *
 * The trailing `hooks` argument a wrapping registry forwards — none when the caller gave none, so a call
 * without hooks reaches the inner registry with the same three arguments as before hooks existed.
 */
import type { ToolCallHooks } from "../../contracts/tools/registry.js";

export function hookArgs(hooks: ToolCallHooks | undefined): [] | [ToolCallHooks] {
  return hooks ? [hooks] : [];
}
