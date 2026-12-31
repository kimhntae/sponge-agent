/**
 * adapters/providers/claudecode/sandbox-claude-settings.ts
 *
 * `SandboxSpec` → Claude Code CLI `--settings` JSON. Pure function.
 *
 * The `claude` subprocess runs with its native tools off and receives only sponge's tools over MCP
 * (`nativeToolsOffArgs`). Every tool call comes back through `delegateToolCall` into `executeToolCall`,
 * so `ToolPolicy`, approval, and the injection scan apply exactly as for the API providers. This block is
 * the second line of defense: it covers the case where native tools are open anyway (isolation stale or
 * failed). Claude Code ships its own OS kernel sandbox, so rather than wrapping it (nested sandboxes are a
 * fragile area), we **steer it through settings**.
 *
 * ⚠️ `allowUnsandboxedCommands: false` is hardcoded and is not exposed as a setting.
 * If this value were the default (true), one line of prompt text would let the model
 * escape the sandbox by itself, because `dangerouslyDisableSandbox` is open. sponge takes in
 * third-party text such as calendar event descriptions and non-owner messages, so a native bash path that
 * skipped the funnel would be a real path, not a theoretical one.
 */
import { assertAllAxesConsumed } from "../../../core/security/sandbox-axes.js";
import { isWithin } from "../../../core/security/path-boundary.js";
import { kernelReadRules } from "../../../core/security/narrow-read.js";
import type { SandboxSpec } from "../../../contracts/security/sandbox.js";

/**
 * Claude Code's in-process tools (Read/Edit/Write/Glob/Grep) are not subprocesses, so the kernel
 * sandbox does not reach them. Those are blocked by permission rules instead —
 * if only one layer is locked, the other stays open.
 *
 * **Rule format** (2026-09-24, corrected after checking code.claude.com/docs/en/permissions):
 * - Absolute paths must start with `//`. `/path` is "relative to the settings source", so the old
 *   output (`Edit(/Users/…/**)`) pointed to the wrong locations entirely.
 * - File permission rules only check `Read` and `Edit`. `Write(...)` path rules are accepted but not
 *   consulted (startup warning) — `Edit` covers Write as well.
 * - Because gitignore syntax is used, `p/**` does not match `p` itself. Here we do not know whether
 *   the path is a file or a directory (pure function — no stat), so we emit both `p` and `p/**`.
 *
 * The gateway runs with native file tools disabled through MCP isolation, so these rules are the second
 * line of defense — they surface on paths where isolation is stale or turned off.
 *
 * **Read re-allow** (2026-09-24 project-fs-boundary D-A3): in `sandbox.filesystem`, when `denyRead` and
 * `allowRead` overlap, **the narrower path wins** (code.claude.com/docs/en/sandboxing) — this matches
 * our `allowReadPaths`, so we pass it through as is. Permission rules, by contrast, always let deny win,
 * so they cannot express an exception. Therefore a **deny entry that contains a re-allow** (sealing the
 * data directory) is not emitted as a permission rule — doing so would block the current project too.
 * Native file tools are disabled by MCP isolation, so what is lost is only the second line.
 *
 * **Write carve-outs** are also passed via `filesystem.denyWrite`. An earlier comment said there was no
 * deny-write axis, but checking the same docs showed that it exists.
 */
function pathRules(tool: "Read" | "Edit", absPath: string): string[] {
  const anchored = `/${absPath}`;
  return [`${tool}(${anchored})`, `${tool}(${anchored}/**)`];
}

/**
 * The write carve-outs Claude Code gets, without any path that lies strictly inside another carve-out — used for both
 * `filesystem.denyWrite` and the `Edit(...)` rules built from it.
 *
 * Claude Code's Linux sandbox (bubblewrap) turns every write-deny entry into a read-only mount, and that includes
 * `Edit` deny rules, not only `filesystem.denyWrite`. A missing entry needs a mount point created first, which cannot
 * be done inside a folder already mounted read-only, so every Bash call failed before it ran (2026-11-23, T-176 F-1:
 * a scheduled run carves out the whole `skills/` folder and the approval record inside it, and the record does not
 * exist until a skill is approved). Dropping the record from `filesystem.denyWrite` alone left the same failure;
 * dropping its `Edit` rules as well cleared it. The parent already refuses the write, so the boundary stays as it
 * was — the same rule as sponge's own bubblewrap plan, which never mounts a zone inside another (`bwrap-plan.ts` D4).
 * Applied on every platform: the output must not depend on which kernel reads it.
 */
function outermostDenyWrites(paths: readonly string[]): string[] {
  // Strictly inside: two spellings of one path (`/a` and `/a/`) are within each other, and neither may drop the other.
  return paths.filter((target) => !paths.some((outer) => isWithin(target, outer) && !isWithin(outer, target)));
}

function buildPermissionDenyRules(spec: SandboxSpec): string[] {
  const rules: string[] = [];
  for (const denied of spec.denyReadPaths) {
    // A deny with a re-allow cannot be a permission rule (see JSDoc); only the filesystem layer gets it.
    if (spec.allowReadPaths.some((allowed) => isWithin(allowed, denied) && allowed !== denied)) continue;
    rules.push(...pathRules("Read", denied));
    rules.push(...pathRules("Edit", denied));
  }
  // Reads of the personal layer stay open (a scheduled run reads `todo.md` and the daily logs); the one read carve-out,
  // `memory.md`, already arrives through `denyReadPaths` above. Here only **writes** are added.
  for (const denied of outermostDenyWrites(spec.denyWritePaths)) {
    rules.push(...pathRules("Edit", denied));
  }
  return [...new Set(rules)];
}

/**
 * The settings as an object, for a caller that hands `claude` one `--settings` value and has keys of its
 * own to put beside these (the provider adds a non-security key). This module emits only the isolation
 * keys (`sandbox`, `permissions`) and never learns what else the caller adds.
 */
export function claudeSandboxSettings(
  spec: SandboxSpec,
  failIfUnavailable: boolean,
): { sandbox: Record<string, unknown>; permissions: { deny: string[] } } {
  const {
    writePaths: _w,
    denyWritePaths: _dw,
    denyReadPaths: _dr,
    allowReadPaths: _ar,
    denyOutboundPorts: _dp,
    // Consumed but not emitted (spec PM-25). claudecode turns native tools off, so a scheduled run's
    // shell is sponge bash under Seatbelt, which carries this rule. What Claude Code makes of an
    // "everything" network rule (`allowedDomains: []`, `deniedDomains: ["*"]`) was not measured, and an
    // unverified rule is not put forward as a security line (run 20261017_cron-home-write D3).
    denyOutboundNetwork: _dn,
    // Consumed but not emitted (T-077): Claude Code settings have no "the entry itself only" write rule — a
    // `denyWrite` on a zone root would close the whole zone (spec PM-23). The shell claudecode uses is sponge
    // bash under Seatbelt, which carries this rule.
    denyUnlinkPaths: _du,
    // Consumed but not emitted (T-1753), for the same reason: there is no "the entry itself only" rule, and a
    // `denyWrite` on a critical folder would close what an approval opened inside it.
    denyUnlinkRoots: _dur,
    // bypass(broadWrite) is consumed but not widened: claudecode turns native tools off and uses
    // sponge bash (Seatbelt) via MCP, so this --settings sandbox is the second line. Widening that line
    // to match bypass would drop the safety net if the native path opens (isolation failure or a config
    // change).
    broadWrite: _bw,
    // Narrowed reads join `filesystem` as depth rules (`kernelReadRules`), which Claude Code reads the same way —
    // the narrower path wins. Permission rules stay on the seals alone: a narrowed root always holds a reopening,
    // and a deny that holds a re-allow is never emitted there. The keychain mach rule (every Seatbelt profile, not
    // this axis) has no settings key; the shell claudecode uses is sponge bash under Seatbelt, which carries it.
    narrowRead: _nr,
    ...rest
  } = spec;
  assertAllAxesConsumed(rest);
  const readRules = kernelReadRules(spec);

  const settings = {
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable,
      filesystem: {
        allowWrite: [...spec.writePaths],
        denyWrite: outermostDenyWrites(spec.denyWritePaths),
        denyRead: [...readRules.denyReadPaths],
        allowRead: [...readRules.allowReadPaths],
      },
      // Uses `deniedDomains`. Unlike `allowedDomains`, it overrides both auto mode's per-command
      // self-declarations and broad allowedDomains wildcards (official docs, gateway-loopback-from-sandbox
      // §2). With no port (empty list) this key is not emitted at all — no regression. Every port in the list (the
      // gateway's, the MCP server's and the browser control ports, T-046) gets the same two entries, in list order.
      // `claude` itself connects to the MCP port, and this key does not stop it: with its own MCP port denied, the CLI
      // still connected and called a tool (measured on macOS, Claude Code 2.1.358, 2026-12-29, T-2361).
      ...(spec.denyOutboundPorts.length > 0
        ? { network: { deniedDomains: spec.denyOutboundPorts.flatMap((port) => [`127.0.0.1:${port}`, `[::1]:${port}`]) } }
        : {}),
    },
    permissions: {
      deny: buildPermissionDenyRules(spec),
    },
  };
  return settings;
}
