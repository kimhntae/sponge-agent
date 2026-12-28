import { tmpdir } from "node:os";
import type { ClaudeCodeMcpOptions } from "../../src/adapters/providers/claudecode/executor.js";

/** Where executor tests let the CLI files go: any folder that exists. Which folder it is in production is the assembly's choice. */
export const CHILD_FILES_DIR = tmpdir();

/** A stand-in MCP endpoint for claudecode executor tests: issues a fixed token and records revocations. */
export function stubMcp(): ClaudeCodeMcpOptions & { readonly revoked: string[] } {
  const revoked: string[] = [];
  return {
    port: 12345,
    issueToken: () => "tok-1",
    revokeToken: (t: string) => {
      revoked.push(t);
    },
    revoked,
  };
}

/** A valid `init` line of a normal claudecode run: only sponge tools, the sponge server connected. `over` replaces fields. */
export function claudeInitLine(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "system",
    subtype: "init",
    tools: ["mcp__sponge__bash", "mcp__sponge__skill_view"],
    mcp_servers: [{ name: "sponge", status: "connected" }],
    ...over,
  });
}

/** `tools` values that make an `init` line malformed (T-1800): missing, not an array, or with an entry that is not a string. */
export const MALFORMED_INIT_TOOLS: ReadonlyArray<readonly [label: string, tools: unknown]> = [
  ["없음", undefined],
  ["null", null],
  ["문자열", "mcp__sponge__bash"],
  ["객체", { 0: "mcp__sponge__bash" }],
  ["객체 항목", [{}]],
  ["null 항목", [null]],
  ["숫자 항목", [1]],
  ["정상 도구와 객체 섞음", ["mcp__sponge__bash", { name: "Bash" }]],
];

/** Every combination of `is_error` and `subtype` tried on a `result` line that comes without `init` (T-1800). */
export const RESULT_FLAG_COMBINATIONS: ReadonlyArray<Record<string, unknown>> = [undefined, false, true, "true", 1].flatMap(
  (isError) => ["success", undefined, "error_x", 1].map((subtype) => ({ is_error: isError, subtype })),
);
