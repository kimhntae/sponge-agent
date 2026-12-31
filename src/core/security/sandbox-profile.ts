/**
 * core/security/sandbox-profile.ts
 *
 * `SandboxSpec` → macOS Seatbelt (SBPL) profile string. Pure function.
 *
 * ⚠️ **Rule order is the meaning.** SBPL gives precedence to later rules, so if the order is
 * reversed, the profile is silently disabled. It is not a syntax error, so no runtime error
 * is raised. When editing this file, always check the snapshot tests as well.
 *
 * Fixed order:
 *   1. (allow default)              — starts from default allow
 *   2. (deny file-write*)           — blocks all writes
 *   3. (allow file-write* …)        — revives only the allowed list = write allowlist
 *   4. (allow file-write* /dev/…)   — device nodes required for process operation, plus the process's own `/dev/fd/N`
 *   5. (deny file-write* …)         — exceptions inside the allowlist = write carve-out
 *   6. (deny|allow file-read* …)    — read deny-list + re-allow. **Ascending path depth**, same
 *                                     depth: allow then deny; later wins, so the narrower rule wins, and
 *                                     ties are denied (same answer as `isReadDenied` in `path-boundary.ts`)
 *
 *   6n. (deny file-read* <narrowed roots>) (allow file-read* <holes>) (allow file-read-metadata (literal <ancestors>))
 *                                   — `narrowRead`, roots and holes in step 6's depth order (the deeper one wins, as in
 *                                     bubblewrap), emitted **just before** step 6 so every seal and sponge reopening
 *                                     there wins over it: narrowing only takes reads away. Ancestor stats are never
 *                                     inside a seal: a metadata allow beats a `file-read*` deny whatever the order
 *                                     (measured on macOS, run T-1162). Null, no lines (no regression).
 *
 *   5d. (deny file-write* (regex <zone root>/<shape>)) — native modules of bun executables, directly under every folder
 *                                     holding a refused code cache (`temp-code-caches.ts`, T-2373), right after the step 5
 *                                     list. Measured on macOS 2026-12-27: writing, creating, removing, moving either way,
 *                                     replacing by a link, `chmod` and hard-linking the file all fail, in any letter case,
 *                                     while it is still read. No refused code cache, no line (no regression).
 *
 *   5b. (deny file-write-unlink (literal …)) — `denyUnlinkPaths`: the entry itself cannot be removed or
 *                                     renamed, its contents stay writable (spec PM-23, T-077). Measured on macOS
 *                                     2026-11-08: under a `subpath` write allow, this line makes `rmdir` and
 *                                     `mv` of the root fail while files and folders inside are still created,
 *                                     removed and moved. Empty list, no line (no regression). The project home
 *                                     and `skills/` ride on it too (T-1187): measured 2026-11-09, it is what
 *                                     stops a folder holding a forged approval record from being moved in.
 *
 *   5a. (deny file-write-unlink <denyUnlinkRoots exact match> <denyUnlinkRoots direct-child regex>)
 *                                   — critical paths (decision E), in **every** session since T-1753, right after 5b.
 *                                     An approved write folder that is itself a critical path (`~/Documents`) is
 *                                     a write root, and a `subpath` allow covers the folder itself. Measured on
 *                                     macOS 2026-11-29: with this line its `mv`, `os.rename` and the folder's own
 *                                     removal by `rm -rf` fail while writing, creating and removing inside it
 *                                     still work. A file approval directly under the home loses only its `rm`: its
 *                                     rename-save (`sed -i`) already fails without the line, the temporary file
 *                                     cannot be made beside it. Empty list, no line (no regression).
 *
 *   5c. (deny file-write-unlink (literal <every folder above a path that stays closed>)) — `foldersToPin`
 *                                     (`holder-pins.ts`), right after 5a: a folder holding the guide or the bundled
 *                                     skills cannot be moved away with them inside, in an approved shell or under
 *                                     bypass (T-2065); under bypass a folder holding a seal neither (T-1109). What is
 *                                     inside stays writable. No such folder, no line (no regression).
 *
 * Step 5 must come **after every write-allow**. Since later rules win, if it is placed before an
 * allow, step 3 revives it and the carve-out silently vanishes. Rule: the write block ends in a deny.
 * If the list is empty, the step 5 block is **not emitted at all**: the profile string of a session
 * without carve-outs must stay byte-identical to before, so the snapshot proves no regression.
 *
 * 6a. (allow file-read-metadata (literal <sealed folders above a write root>))
 *      — `stat` of each read-denied folder **itself** on the way down to a write root inside a seal (spec PM-19).
 *      The data directory is read-denied as a whole, and the home and the project's shared folder are write
 *      roots inside it. Tools call `stat`/`lstat` on the components above their working folder — BSD
 *      `mkdir -p <absolute path>` (measured on macOS, 2026-10-13), `git init`, `pnpm`, `python3 -m venv`
 *      (measured, run T-1162) — so without this line they die at the data directory or at `projects/`. Today
 *      the lines are the data directory and `projects/`; the shared zone is already re-allowed and needs none.
 *      `literal`, never `subpath`: listing a folder, `stat` of anything else below it, and reading contents
 *      stay denied. Opening `projects/` shows how many projects exist (its link count), never their names or
 *      contents — accepted by the user (2026-11-09, T-1168). Derived from `writePaths`, `denyReadPaths` and
 *      `allowReadPaths`, not a new axis; they are the folders bubblewrap makes traverse-only (`bwrap-plan.ts`).
 *      No such folder, no line (no regression). Tier decisions and the claudecode settings do not get it.
 *      **Order**: a `file-read-metadata` allow beats a `file-read*` deny wherever it stands (measured on macOS,
 *      run T-1162); "later wins" holds only between rules of the same operation. The line sits last for
 *      reading, not for meaning. The flip side: it opens the `stat` of whatever it names even inside a seal,
 *      so it must only ever name folders above a write root.
 *
 * 7. (deny network-outbound …)     — blocks the gateway port (2026-09-28, gateway-loopback-from-sandbox), then
 *    sponge's other loopback ports — its MCP server (T-2361) and the browser control ports (T-046) — in a block of
 *    their own, so a gateway-only list prints what it always did.
 *    `network-outbound` is a **different SBPL operation class** from `file-write*`/`file-read*`, so
 *    it does not interact with the order above; it means the same anywhere. If `denyOutboundPorts` is empty,
 *    this block is also not emitted (same no-regression rule). **The host must be the `localhost` token**.
 *    `remote tcp` rejects literal IPs ("127.0.0.1", "[::1]") with a parse error (measured on macOS,
 *    2026-09-28: `sandbox-exec: host must be * or localhost in network address`).
 *    One `localhost` rule blocks both IPv4 and IPv6 loopback, **even via numeric addresses** (verified).
 * 8. (deny network-outbound (remote ip)) — every outbound IP connection, only when `denyOutboundNetwork`
 *    (spec PM-25). Same operation class as 7, so order does not matter; false emits nothing (no regression).
 *    With it come four denials of exits through processes outside the sandbox: the DNS resolver's mach
 *    service, unix-socket connections, `lsopen` and `appleevent-send`. None is a file operation, so the
 *    order above does not touch them.
 *    When it is false the IP and DNS lines are left out, but unix-socket connections stay denied in **every** shell,
 *    the live owner's and bypass included (spec PM-04, PM-06, PM-14, T-2360): a program outside the sandbox does what
 *    it is asked over its socket, so a shell that reaches one writes and reads what the rules above refuse. No axis,
 *    like the keychain line: nothing may turn it off. A narrowed shell (`narrowRead`, spec PM-25, T-1162) also keeps
 *    `lsopen` and `appleevent-send` denied.
 *    **Only the DNS resolver's socket is reopened.** It belongs to the system, so a shell cannot replace it. Do not
 *    reopen a folder the shell can write to, `$TMPDIR` included: a socket stays connected to its server when it is
 *    moved, so one from outside can be brought into that folder (measured on macOS, 2026-12-27, run
 *    20261227_owner-shell-unix-socket). With this one socket git, curl, node, npm, python, ruby, go and clang worked;
 *    a program that connects to a socket it made itself (python's `multiprocessing.Manager`) does not.
 * 9. (deny mach-lookup <keychain daemon>) — always, last. The keychain daemon's two mach names
 *    (`KEYCHAIN_MACH_SERVICES` in `sandbox-defaults.ts`): a credential store reached without a path, closed in
 *    every shell, the live owner's included (spec PM-06, T-1167). Not a file operation, so order does not touch
 *    it; it has no axis because nothing may turn it off. Every profile therefore ends with this line.
 *
 * ## `broadWrite` (bypass, spec PM-14, 2026-09-28) — when non-null, the write block order grows
 *
 * If `broadWrite` is null, none of the blocks below are emitted (byte-level no regression). If non-null,
 * two lines are inserted after `(deny file-write*)` and **before** existing step 3 (`writePaths` allow):
 *
 *   3a. (allow file-write* (subpath "/"))                     — full reopening
 *   3b. (deny file-write* <all denyReadPaths> <denyWrite> + <denyWriteSegments regex>)
 *        — re-blocks seals, credentials, persistence
 *
 * Existing steps 3–6 (`writePaths` allow, devices, carve-out deny, read rules) follow unchanged;
 * step 5 (carve-out deny) comes **after** 3b, so managed and personal-layer files stay blocked (the later
 * rule wins). Critical paths (5a) and the pinned holders (5c) are not bypass blocks — every session gets them.
 *
 * The "direct children" of `denyUnlinkRoots` (`["/", userHome]`) are a regex, not a `readdir` listing:
 * `^<root>/[^/]+$` — no IO, and folders created later are caught too. The premise that `writePaths`
 * never carries grants inside a seal (`isWriteRootAllowed`) still holds, so 3a never revives a seal.
 */
import path from "node:path";
import { assertAllAxesConsumed } from "./sandbox-axes.js";
import { isReadDenied, isWithin, pathDepth } from "./path-boundary.js";
import { foldersToPin } from "./holder-pins.js";
import { narrowReadAncestors, narrowReadHoles } from "./narrow-read.js";
import { KEYCHAIN_MACH_SERVICES } from "./sandbox-defaults.js";
import { TEMP_BUN_MODULE_NAME, tempBunModuleZones } from "./temp-code-caches.js";
import type { SandboxSpec } from "../../contracts/security/sandbox.js";

/**
 * The socket the system DNS resolver answers on (`/var/run` is `/private/var/run`; the kernel matches the resolved
 * path). Reopened for every shell that has the network, which otherwise cannot resolve a name.
 */
const MDNS_RESPONDER_SOCKET = "/private/var/run/mDNSResponder";

/**
 * Escapes an SBPL regex literal. Unlike `escapeSbplString`, it must also escape regex metacharacters
 * (`.`, `*`, `(`, etc.). Order: metacharacters first (incl. backslash), then the SBPL terminator `"`.
 */
function escapeSbplRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/"/g, '\\"');
}

/**
 * Persistence segment → SBPL regex deny rule. `dir` covers that path and its descendants;
 * `file` matches only paths that end exactly in that file.
 */
function segmentDenyRule(seg: { segment: string; kind: "dir" | "file" }): string {
  const esc = escapeSbplRegexLiteral(seg.segment);
  const suffix = seg.kind === "dir" ? "(/|$)" : "$";
  return `(deny file-write* (regex #"/${esc}${suffix}"))`;
}

/**
 * SBPL regex for the **direct children** of `root`: `^<root>/[^/]+$`. `root === "/"` is a special case
 * (it already ends in `/`), so it uses `/[^/]+$` as is — else `^//[^/]+$` matches nothing.
 */
function childOfRootRegex(root: string): string {
  if (root === "/") return "^/[^/]+$";
  return `^${escapeSbplRegexLiteral(root)}/[^/]+$`;
}

/**
 * Device nodes the shell and child processes must be able to write to for normal operation.
 * Redirection (`> /dev/null`) and terminal output depend on these.
 */
const ESSENTIAL_WRITE_LITERALS: readonly string[] = [
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/tty",
];

/**
 * The process's own open descriptors (`/dev/fd/<number>`). On Darwin `/dev/stdout`·`/dev/stderr` are symlinks to
 * `fd/1`·`fd/2` and Seatbelt checks the resolved path, so the literals above alone leave `echo x > /dev/stderr`
 * failing with EPERM — whatever stdio is (socket, pipe or file; measured 2026-11-08, T-1048). This grants no new
 * write: opening `/dev/fd/N` dups an fd the process already holds and cannot exceed that fd's open mode (a read-only
 * fd answers EACCES), which `>&N` could already use. Anchored to digits, so `/dev/fd` itself and other names stay out.
 */
const OWN_DESCRIPTOR_WRITE_REGEX = "^/dev/fd/[0-9]+$";

/**
 * Escapes an SBPL string literal.
 * If a path contains `"` or `\`, the profile syntax breaks and `sandbox-exec` rejects it.
 */
function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function subpathRules(operation: string, paths: readonly string[]): string[] {
  return paths.map((p) => `(${operation} (subpath "${escapeSbplString(p)}"))`);
}

function orderedReadRules(deny: readonly string[], allow: readonly string[]): string[] {
  type Rule = { op: "allow" | "deny"; path: string; depth: number };
  const rules: Rule[] = [
    ...allow.map((p): Rule => ({ op: "allow", path: p, depth: pathDepth(p) })),
    ...deny.map((p): Rule => ({ op: "deny", path: p, depth: pathDepth(p) })),
  ];
  // Stable sort — preserves the allow-before-deny order at the same depth and the input order.
  rules.sort((a, b) => a.depth - b.depth || (a.op === b.op ? 0 : a.op === "allow" ? -1 : 1));
  return rules.map((r) => `(${r.op} file-read* (subpath "${escapeSbplString(r.path)}"))`);
}

/**
 * Read-denied folders above a write root inside a seal — step 6a of the header: from the outermost seal holding
 * the write root down to the write root's parent, each kept only while it is still read-denied (a folder a
 * re-allow already opens needs no line). Input order and duplicates do not change the result (the kernel
 * fingerprint must not flap).
 */
function sealedFoldersAboveWriteRoots(spec: SandboxSpec): string[] {
  const found = new Set<string>();
  for (const writable of spec.writePaths) {
    const holding = spec.denyReadPaths.filter((sealed) => writable !== sealed && isWithin(writable, sealed));
    if (holding.length === 0) continue;
    const outermost = holding.reduce((a, b) => (pathDepth(b) < pathDepth(a) ? b : a));
    for (let dir = path.dirname(writable); isWithin(dir, outermost); dir = path.dirname(dir)) {
      if (isReadDenied(dir, spec)) found.add(dir);
      if (dir === outermost) break;
    }
  }
  return [...found].sort();
}

/**
 * Builds the profile string.
 *
 * If `writePaths` is empty, all writes are denied — the intended fail-closed behavior, and
 * callers must ensure they never pass an empty list.
 */
export function buildSeatbeltProfile(spec: SandboxSpec): string {
  const {
    writePaths: _w,
    denyWritePaths: _dw,
    denyReadPaths: _dr,
    allowReadPaths: _ar,
    denyOutboundPorts: _dp,
    denyOutboundNetwork: _dn,
    denyUnlinkPaths: _du,
    denyUnlinkRoots: _dur,
    broadWrite: _bw,
    narrowRead: _nr,
    ...rest
  } = spec;
  assertAllAxesConsumed(rest);

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "",
    "; write: allowlist — deny everything, then re-allow only the listed paths",
    "(deny file-write*)",
  ];

  if (spec.broadWrite !== null) {
    const { denyWrite, denyWriteSegments } = spec.broadWrite;
    lines.push(
      "",
      "; bypass: widen writes to everything (/), but block the sealed, credential and persistence paths again",
      '(allow file-write* (subpath "/"))',
      ...subpathRules("deny file-write*", [...spec.denyReadPaths, ...denyWrite]),
      ...denyWriteSegments.map(segmentDenyRule),
    );
  }

  lines.push(
    ...subpathRules("allow file-write*", spec.writePaths),
    `(allow file-write* ${ESSENTIAL_WRITE_LITERALS.map((p) => `(literal "${escapeSbplString(p)}")`).join(" ")} (regex #"${OWN_DESCRIPTOR_WRITE_REGEX}"))`,
  );

  if (spec.denyWritePaths.length > 0) {
    lines.push("", "; write carve-out: exceptions inside the allowlist — the last rule wins, so they must come after the allow");
    lines.push(...subpathRules("deny file-write*", spec.denyWritePaths));
  }

  const bunModuleZones = tempBunModuleZones(spec.denyWritePaths);
  if (bunModuleZones.length > 0) {
    lines.push(
      "; temporary zone: native modules that bun executables unpack and load again — refused by the shape of the name",
      ...bunModuleZones.map((zone) => `(deny file-write* (regex #"^${escapeSbplRegexLiteral(zone)}/${TEMP_BUN_MODULE_NAME}(/|$)"))`),
    );
  }

  if (spec.denyUnlinkPaths.length > 0) {
    lines.push(
      "",
      "; temporary zone roots: the folder itself cannot be removed or moved, its contents stay writable",
      `(deny file-write-unlink ${spec.denyUnlinkPaths.map((p) => `(literal "${escapeSbplString(p)}")`).join(" ")})`,
    );
  }

  const { denyUnlinkRoots } = spec;
  if (denyUnlinkRoots.length > 0) {
    lines.push(
      "",
      "; critical paths: unlink/rename of each root and its direct children is always denied, in every session (decision E, T-1753)",
      `(deny file-write-unlink ${denyUnlinkRoots.map((r) => `(literal "${escapeSbplString(r)}")`).join(" ")} ${denyUnlinkRoots.map((r) => `(regex #"${childOfRootRegex(r)}")`).join(" ")})`,
    );
  }

  const holders = foldersToPin(spec);
  if (holders.length > 0) {
    lines.push(
      "; folders that hold a closed path — moving or removing one would carry that path out from under its rule (T-1109, T-2065)",
      `(deny file-write-unlink ${holders.map((p) => `(literal "${escapeSbplString(p)}")`).join(" ")})`,
    );
  }

  if (spec.narrowRead !== null) {
    // Before the read block on purpose (6n in the header): every seal and every sponge reopening there comes later
    // and wins over this block, so narrowing can only take reads away from what the block below allows.
    const holes = narrowReadHoles(spec);
    const ancestors = narrowReadAncestors(spec);
    lines.push("", "; read: narrowed — a session that must not read the user's private data; tool folders and its work reopened");
    // Depth order like step 6, so a hole wider than a narrowed root (an approved read of `/Users`) does not reopen
    // the whole home here while bubblewrap and Claude Code, which order by depth, keep it closed.
    lines.push(...orderedReadRules(spec.narrowRead.denyRoots, holes));
    if (ancestors.length > 0) {
      lines.push(
        "; read: stat of the folders above a reopened path — the folder itself only, never inside a seal",
        `(allow file-read-metadata ${ancestors.map((p) => `(literal "${escapeSbplString(p)}")`).join(" ")})`,
      );
    }
  }

  if (spec.denyReadPaths.length > 0) {
    lines.push("", "; read: deny-list — only the listed paths are denied");
    if (spec.allowReadPaths.length === 0) {
      // A session without re-allows is byte-identical to the old output (snapshot no-regression).
      lines.push(...subpathRules("deny file-read*", spec.denyReadPaths));
    } else {
      lines.push("; with re-allows — ascending by depth, ties put allow before deny (the last rule wins = the narrower one wins, a tie denies)");
      lines.push(...orderedReadRules(spec.denyReadPaths, spec.allowReadPaths));
    }
  }

  const statOnlyFolders = sealedFoldersAboveWriteRoots(spec);
  if (statOnlyFolders.length > 0) {
    lines.push(
      "",
      "; read: stat of the sealed folders above a write root — each folder itself only, no listing, nothing below it",
      `(allow file-read-metadata ${statOnlyFolders.map((dir) => `(literal "${escapeSbplString(dir)}")`).join(" ")})`,
    );
  }

  const [gatewayPort, ...otherPorts] = spec.denyOutboundPorts;
  if (gatewayPort !== undefined) {
    // SBPL's `remote tcp` host rejects literal IPs — writing "127.0.0.1" or "[::1]" makes
    // sandbox-exec die with a parse error ("host must be * or localhost in network address",
    // measured on macOS, 2026-09-28). The `localhost` token blocks IPv4 (127.0.0.1) and
    // IPv6 (::1) loopback both, even when connecting by numeric address — verified. One rule is enough.
    lines.push(
      "",
      "; network: block outbound connections to the gateway listen port — closes the unauthenticated loopback RPC route",
      `(deny network-outbound (remote tcp "localhost:${gatewayPort}"))`,
    );
  }

  if (otherPorts.length > 0) {
    // Same rule shape as the gateway port. The MCP server's port: a shell holding a leaked token could call another
    // session's tools (T-2361). The browser control ports the gateway reserved at startup: a shell that reached one
    // could drive the project browser and read its cookies (spec PM-27, measured T-046 §2). One line names both kinds,
    // since the list does not say which port is which.
    lines.push(
      "",
      "; network: block outbound connections to the MCP server and the browser control ports — the shell must not call session tools or drive a project browser",
      ...otherPorts.map((port) => `(deny network-outbound (remote tcp "localhost:${port}"))`),
    );
  }

  if (spec.denyOutboundNetwork) {
    // `remote ip` with no address covers every IP destination, loopback included. On its own it left four
    // exits open, each through a process outside the sandbox (measured on macOS 15, 2026-10-17, run
    // 20261018_cron-secret-isolation §2): system DNS lookups go through mDNSResponder, so a name can carry
    // data out; a unix socket reaches any local daemon; `open` asks LaunchServices to start an app; an Apple
    // Event drives another app. Each rule below closed its exit on the real kernel, `lsopen` alone being what
    // stops `open`, while git, node and file access kept working.
    lines.push(
      "",
      "; network: block every outbound IP connection — a session that is not the live owner's (spec PM-25)",
      "(deny network-outbound (remote ip))",
      "; network: and the exits that go through a process outside the sandbox — DNS, unix sockets, open, Apple Events",
      '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
      "(deny network-outbound (remote unix-socket))",
      "(deny lsopen)",
      "(deny appleevent-send)",
    );
  } else {
    // The shell has the network, but a unix socket leads to a program outside the sandbox that would act for it: an
    // agent socket signs with the user's keys, a terminal server runs commands. Closed whoever the session is (step 8
    // of the header). DNS resolution itself goes through the mDNSResponder socket (measured on macOS 15, 2026-11-09:
    // with every unix socket denied, `curl` fails with "Could not resolve host"), so that one is reopened, after the
    // deny; the mach service stays open as well.
    lines.push(
      "",
      "; network: open — but unix sockets reach programs outside the sandbox, so only the DNS resolver's is left open",
      "(deny network-outbound (remote unix-socket))",
      `(allow network-outbound (remote unix-socket (path-literal "${MDNS_RESPONDER_SOCKET}")))`,
    );
    if (spec.narrowRead !== null) {
      // A narrowed shell (a scheduled run on macOS, spec PM-25, T-1162): an Apple Event reads another app's data and
      // `open` hands a URL to the logged-in browser, which would read for it what the narrowing denies.
      lines.push(
        "; network: a narrowed shell also keeps the exits that read through another app closed (spec PM-25)",
        "(deny lsopen)",
        "(deny appleevent-send)",
      );
    }
  }

  // Every profile, no axis: spec PM-06 cannot be switched off, so there is nothing to turn (T-1167).
  lines.push(
    "",
    "; keychain: the daemon serves items outside the sandbox — closed in every shell (the files are sealed already)",
    `(deny mach-lookup ${KEYCHAIN_MACH_SERVICES.map((name) => `(global-name "${name}")`).join(" ")})`,
  );

  return lines.join("\n");
}
