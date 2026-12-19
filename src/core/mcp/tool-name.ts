/**
 * core/mcp/tool-name.ts
 *
 * MCP tool name normalization — pure functions. No IO.
 *
 * **Why it is needed**: Claude Code exposes MCP tools to the model as `mcp__<server>__<tool>` names
 * (measured 2026-08-09). sponge's decisions, however, are all based on **internal names** —
 * `THIRD_PARTY_CHANGE_DENY_RULES`(`"bash"`·`"write_file"`), `ElevatedExecPolicy`(`toolName !== "bash"`),
 * `bashCommandOf`, and the path-declaring tool names keyed by `PATH_DECLARERS`.
 *
 * If the prefix is not stripped, **every such match fails and passes silently.** The policy is live
 * but blocks nothing, and it looks like a successful MCP integration. So normalization is done once,
 * at the server boundary, in **one place**. Per-policy prefix checks leave the same hole if one is missed.
 */
import { MCP_BRIDGE_PROVIDER_ID } from "../../contracts/providers/descriptor.js";
import { bareToolName, type ToolNaming } from "../tools/tool-name-placeholder.js";

/** Server name sponge registers with `--mcp-config`. It is the basis for the prefix. */
export const MCP_SERVER_NAME = "sponge";

const SPONGE_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

/**
 * Server-level allow token passed to `--allowedTools`.
 *
 * `-p` is non-interactive and has no approval surface, so without this allowance MCP tool calls
 * are rejected with "you haven't granted it yet". `--tools ""` (availability filter) is
 * a **different axis**, so both are required.
 */
export const MCP_SERVER_ALLOW_TOKEN = `mcp__${MCP_SERVER_NAME}`;

/**
 * Strips the sponge MCP prefix to get the internal tool name.
 *
 * **Other servers' prefixes are not stripped.** Turning `mcp__other__bash` into `bash` would
 * make another server's tool look like ours and apply our policy to it. Names without the sponge
 * prefix are returned unchanged.
 */
export function stripMcpPrefix(name: string): string {
  return name.startsWith(SPONGE_PREFIX) ? name.slice(SPONGE_PREFIX.length) : name;
}

/**
 * The name a model on the MCP bridge calls an internal tool by — the inverse of `stripMcpPrefix`.
 *
 * Text the model reads (history tool lines, the failover notice) must name tools the way the model can call
 * them: a model that copies `bash` from its history gets "No such tool available" from the Claude Code CLI,
 * which never forwards an unprefixed name to the sponge server (T-1177). A name already carrying the
 * prefix is returned unchanged.
 */
export function spongeMcpToolName(name: string): string {
  return name.startsWith(SPONGE_PREFIX) ? name : `${SPONGE_PREFIX}${name}`;
}

/**
 * How the model of `provider` calls sponge tools: the MCP bridge's model only by their MCP names, every other
 * provider's by the internal names. The one place that maps a provider to its naming — model-facing text that
 * names a tool (history lines, the system prompt, the `/skill new` turn) is filled with this, so a new provider
 * that names tools differently changes one line.
 */
export function toolNamingFor(provider: string): ToolNaming {
  return provider === MCP_BRIDGE_PROVIDER_ID ? spongeMcpToolName : bareToolName;
}

/**
 * Whether the advertised tool list consists **only of sponge MCP tools**.
 *
 * The first line of defense, `--tools ""` turning every native tool off, depends on what the CLI makes
 * of that flag, so it would **fail open** if a CLI version stopped honoring it (native tools advertised
 * unchecked). This function checks the `init` event result and **flips that failure to fail-closed** — the
 * second line of defense. Instead of trusting the argument, it checks the result.
 *
 * An empty array is also `false`. A session with no tools is not a normal state — but in claudecode `"mcp"`
 * mode, this case (no registry entry → degraded passthrough) is handled first by a dedicated branch in
 * `checkToolIsolation`, so it never reaches this function.
 */
export function isolatesToSpongeTools(advertised: readonly string[]): boolean {
  if (advertised.length === 0) return false;
  return advertised.every((name) => name.startsWith(SPONGE_PREFIX));
}

/** Tools the `claude-native` backend of `web_search` is expected to advertise — exactly these two. */
const CLAUDE_NATIVE_SEARCH_TOOLS = new Set(["StructuredOutput", "WebSearch"]);

/**
 * Isolation check for the `claude-native` backend (`search-providers/claude-native.ts`). It is a separate
 * function because it checks the **opposite invariant** of `isolatesToSpongeTools`. The claudecode executor
 * requires "only sponge MCP tools", but the claude-native child process must advertise the reverse:
 * "no sponge MCP at all, and exactly `{StructuredOutput, WebSearch}`". If any MCP server is attached,
 * its tools could unintentionally leak into the search-only session, so `mcpServerCount` is checked too.
 *
 * If any of these differs, it returns `false` — the caller then immediately kills the child process and
 * handles it as `bad_response` (a fallback target, not a crash). Like `isolatesToSpongeTools`,
 * it follows the principle of checking the result.
 */
export function isolatesToClaudeNativeSearch(
  advertised: readonly string[],
  mcpServerCount: number,
): boolean {
  if (mcpServerCount !== 0) return false;
  if (advertised.length !== CLAUDE_NATIVE_SEARCH_TOOLS.size) return false;
  return advertised.every((name) => CLAUDE_NATIVE_SEARCH_TOOLS.has(name));
}
