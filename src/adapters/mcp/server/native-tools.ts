/**
 * adapters/mcp/server/native-tools.ts
 *
 * The first line of defense that keeps Claude Code native tools out of a claudecode run: `--tools ""`
 * turns every built-in tool off, so only the tools of the attached MCP servers are advertised.
 *
 * **Why not a deny list**: until 2026-11-13 this file held a name list for `--disallowedTools`
 * (measured on claude 2.1.226, then patched on 2.1.233, 2.1.316 ...). Every CLI upgrade that added a tool
 * left it stale, and the init check then aborted every `cc-*` run (six times). The list was a copy of
 * knowledge only the CLI has; turning built-ins off as a whole removes that copy (T-290).
 *
 * **Measured 2026-11-13** (claude 2.1.323, the `tools` array of the `init` event, real sponge MCP server
 * with the 27 known tools): `--tools ""` + sponge mcp-config advertised 27 tools, 0 native, every
 * `mcp__sponge__*` present; `--tools ""` + an empty mcp-config advertised 0. Without a filter the same CLI
 * advertised 25 native tools. Earlier measurements still hold: `--allowedTools` does not filter
 * availability, and `--disallowedTools "*"` also removes MCP tools.
 *
 * **The guarantee still comes from verification, not this argument.** The claudecode executor checks the
 * `init` event (`isolatesToSpongeTools` in `core/mcp/tool-name.ts`) and aborts the run if any native tool
 * appears, so if a future CLI changes what `--tools ""` means, runs fail closed. Re-check with TC-CC-01
 * after a CLI upgrade.
 */

/**
 * Arguments that turn every native tool off. The empty string must stay its own argv element (the CLI
 * reads it as "no tools"); a fresh array each call so a caller's mutation cannot leak into the next run.
 */
export function nativeToolsOffArgs(): string[] {
  return ["--tools", ""];
}
