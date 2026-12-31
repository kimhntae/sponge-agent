/**
 * contracts/security/sandbox.ts
 *
 * Contract for the OS kernel filesystem boundary.
 *
 * ## Boundary model
 *
 * | Axis | Model |
 * |---|---|
 * | Write | allowlist **− carve-out** — deny everything outside the list, and also deny exceptions inside it |
 * | Read | deny-list **+ re-allow** — deny only the listed paths, but open narrower re-allows inside denied areas |
 *
 * Reads are not locked down with an allowlist for the live owner: `~/.gitconfig`, global node modules, and
 * caches would become unreadable and routine commands would break constantly. Writes and deletes do the greater
 * damage. A session that is not the live owner's gets one more read axis on top, `narrowRead` — the home is
 * denied and only tool folders and the paths its work needs are reopened (measured on macOS, run T-1162).
 *
 * ## Why writes got a carve-out (2026-09-18)
 *
 * The personal layer (`memory.md`, `todo.md`, `memory/`) sits **inside** the project directory, so a pure
 * allowlist cannot express "the project is writable but the personal layer is not". Splitting the allowlist
 * into subpaths breaks whenever a new file appears, and it would also change the decision semantics of
 * `delete-guard.ts`, which reads `writePaths` as a list of *work roots*. So we chose to **change the model**.
 *
 * ## When adding an axis, always do this (re-examine the meaning of ordering)
 *
 * Adding an axis means the boundary model changes, and each consumer expresses **priority differently**:
 *
 * | Consumer | What determines priority |
 * |---|---|
 * | `core/security/path-boundary.ts` | **Condition order** — write deny checked first; read uses the narrowest match |
 * | `core/security/sandbox-profile.ts` | **Rule order** — SBPL lets the last match win, so deny comes after allow; reads go by ascending depth |
 * | `adapters/providers/claudecode/sandbox-claude-settings.ts` | `filesystem`: Claude Code lets the narrower path win. Permission rules are deny-first, so a deny holding a re-allow is not emitted |
 * | `platform/sandbox/normalize.ts` | Order-free, but **a new axis silently vanishes unless mapped here** |
 * | `adapters/tools/bash/persistent-shell.ts` (`kernelFingerprint`) | Merges axis values into the fingerprint; an omitted axis lets a toggle skip the shell rebuild |
 * | `core/security/bwrap-plan.ts` | **Mount depth** — a deeper mount covers a shallower one; write carve-outs win at any depth, so write roots inside them are dropped |
 *
 * The consumers ask the compiler to confirm axis exhaustion via `assertAllAxesConsumed` in
 * `core/security/sandbox-axes.ts` (find them with `grep -rn assertAllAxesConsumed src`). Adding an axis
 * turns each of them into a compile error. Do not silence those errors; refill the table above.
 * **The spec-building side** (the `normalizeSandboxSpec({...})` call in `app/security/sandbox-resolver.ts`)
 * is also an object literal and fails to compile the same way. It is not a consumer, but it is easy to
 * miss when adding an axis.
 */

export type SandboxSpec = {
  /** Absolute paths allowed for writing. Everything outside this list is denied (denyAllExcept). */
  readonly writePaths: readonly string[];
  /**
   * Exceptions inside the write allowlist. Deny beats allow.
   *
   * Reads are not affected — writes and reads sit on separate axes. A path that must also be unreadable
   * (personal memory and the user profile outside the live owner's conversation, spec PM-25) goes into
   * `denyReadPaths` as well.
   */
  readonly denyWritePaths: readonly string[];
  /** Absolute paths denied for reading. Everything else is readable (allowAllExcept). */
  readonly denyReadPaths: readonly string[];
  /**
   * Re-allows **inside** a read-denied area (2026-09-24 project-fs-boundary D-A3).
   *
   * When rules overlap, **the narrower (deeper) path wins. At equal depth, deny wins**. Same meaning as
   * Claude Code `sandbox.filesystem.allowRead`, so it is passed through as-is. Main use:
   * sealing the data directory — put all of `spongeDataDir` in `denyReadPaths` and re-open only the current
   * `projectDir` and `skills/` here. It seals an area rather than enumerating a list, so transcripts of other
   * sessions created after the shell starts are also blocked.
   *
   * A narrow deny inside a broad allow is kept — this axis cannot be used to revive credentials.
   */
  readonly allowReadPaths: readonly string[];
  /**
   * Loopback ports the shell may not connect to (2026-09-28 gateway-loopback-from-sandbox; a list since T-046).
   * The first is the gateway listen port: the kernel closes the path where a sandboxed process calls gateway RPC
   * at `ws://127.0.0.1:<port>` via unauthenticated loopback trust (`ws-connection.ts` D16). Then comes the port of
   * sponge's own MCP server (T-2361). Its first wall is the session token; this is the second, so a shell that got
   * hold of a leaked token still cannot call another session's tools. The rest are the browser control ports the
   * gateway reserved at startup (`platform/browser/port-pool.ts`): a project Chrome is driven over one of them, and a
   * shell that reached it could read the browser's cookies. All are fixed before any shell starts, because a shell's
   * rules are set when it is spawned.
   *
   * Empty means no rule is emitted — the value for callers that assemble without the gateway (tests). With one
   * port, every consumer's output stays byte-for-byte what the single-port field produced.
   */
  readonly denyOutboundPorts: readonly number[];
  /**
   * Blocks every outbound IP connection from the shell (spec PM-25, 2026-10-17). True for a session whose reads
   * are narrowed on a backend where that narrowing was not measured, and for a third party
   * (`shellHasNetwork` in `core/security/trust-capabilities.ts`): a scheduled run reads outside text unattended,
   * and its shell may reach the network only where it provably cannot read personal data (both measured backends, T-1162·T-1178). Besides IP connections it closes the exits measured on the real
   * kernel: system DNS lookups, unix sockets, LaunchServices `open` and Apple Events (`sandbox-profile.ts`).
   * False emits no rule; every consumer's output must stay byte-for-byte as before this axis existed.
   *
   * It does not replace `denyOutboundPorts`: that rule is session-independent and stays when this is true.
   */
  readonly denyOutboundNetwork: boolean;
  /**
   * Entries whose **own** removal or move is denied, while what is inside them stays as writable as before
   * (spec PM-23, T-077): the temporary zone roots. `writePaths` opens a zone with its whole subtree, which also
   * lets the root entry itself be deleted or renamed — a command that hides the root behind a variable
   * (`d=$TMPDIR; rm -rf "$d"`) passes the bash gate, so the kernel has to refuse it.
   *
   * The project home is pinned the same way in every session (`homePinnedFolders` in
   * `core/security/sandbox-defaults.ts`): moving it away and a copy with forged instruction files into its place
   * would sidestep the file rules of non-owner sessions, which match only their own paths. (`skills/` is no longer
   * pinned: the approval record left the home, T-1559.)
   *
   * The resolver leaves out a root an approved write path covers (a session or permanent write grant, or a
   * "once" approval through `extendKernelForOnce`), so removing the zone folder after approval succeeds (PM-07).
   * Required, not optional: a producer that forgot it would fall to the open side without a compile error.
   * An empty list emits no rule; every consumer's output stays byte-for-byte as before this axis existed.
   */
  readonly denyUnlinkPaths: readonly string[];
  /**
   * The roots of the critical paths (realpath): each root and each of its direct children cannot be removed or
   * renamed, whatever covers it — `criticalPathRoots` in `core/security/delete-guard.ts`, `["/", userHome]`, the
   * same set `isCriticalPath` judges for the file tools and the shell command reading. Set in every session
   * (T-1753, user decision 2026-11-29): an approved write folder that is itself a critical path (`~/Documents`)
   * is a write root, and a write rule covers the folder itself, so without this a shell could remove it
   * (measured with `sandbox-exec`, #3376). Bypass reads the same axis (spec PM-14, decision E).
   *
   * Unlike `denyUnlinkPaths`, no approval lifts it: removing a critical path is refused on every route in every
   * mode. What is inside a critical folder stays as writable as its rules make it.
   * An empty list emits no rule; every consumer's output stays byte-for-byte as before this axis existed.
   */
  readonly denyUnlinkRoots: readonly string[];
  /**
   * Narrowed reads for a session that must not read the user's private data (spec PM-25 run T-1162, stage A):
   * non-null for sessions whose input is not the live owner (`userDataRead` in `core/security/trust-capabilities.ts`).
   * A scheduled run reads outside text unattended, so its shell reads only what its work needs.
   *
   * - `denyRoots` — areas the shell does not read: the user home, and the per-user folder that holds `$TMPDIR` on
   *   macOS (`/private/var/folders/<a>/<b>`, app caches live beside the temp folder). Unlike `denyReadPaths`
   *   these are **not seals**: they are reopened by `allowRoots`, approved reads and the paths sponge already
   *   reopens, and nothing about guides, bundled skills or write roots is judged against them.
   * - `allowRoots` — reopened inside `denyRoots`: tool install folders (`buildToolReadRoots`), approved read
   *   paths, the temporary zone. The resolver leaves out anything at or under a seal, so a seal still wins in every
   *   consumer, including those that order by depth alone (bubblewrap).
   *
   * Write roots are readable as well (a write root lets reads through, spec PM-09); consumers derive that from
   * `writePaths` (`narrowReadHoles` in `core/security/narrow-read.ts`). The keychain daemon is not part of this
   * axis: every Seatbelt profile closes it (`KEYCHAIN_MACH_SERVICES` in `core/security/sandbox-defaults.ts`, T-1167).
   * File-tool decisions ignore this axis — outside paths are already refused there for these sessions.
   * Null emits nothing; every consumer's output stays byte-for-byte as before this axis existed.
   */
  readonly narrowRead: {
    readonly denyRoots: readonly string[];
    readonly allowRoots: readonly string[];
  } | null;
  /**
   * Non-null only for bypass sessions (spec PM-14, 2026-09-28). Widens the write allowlist to `/`,
   * but re-denies seals, credentials and persistence (decision F); critical paths are `denyUnlinkRoots`, an axis
   * of every session. Null emits no rule;
   * every consumer's output must stay byte-for-byte as before this axis existed (no regression).
   */
  readonly broadWrite: {
    /** Home/system absolute persistence paths (realpath); same as `BypassView.persistenceRoots`. */
    readonly denyWrite: readonly string[];
    /** Location-free persistence segments; `kind` sets the SBPL suffix (`dir`→`(/|$)`, `file`→`$`). */
    readonly denyWriteSegments: readonly { readonly segment: string; readonly kind: "dir" | "file" }[];
  } | null;
};

/**
 * A value that exists only when the kernel can **actually** enforce this boundary.
 *
 * It is separate from `SandboxSpec` because the two questions differ:
 *
 * - `SandboxSpec` — "May this session touch these paths?" It is a pure string comparison, so it is
 *   **OS-independent**, and it is the first line of defense for in-process file tools (`write_file`,
 *   `read_file`, …); computed **always**, regardless of config.
 * - `KernelSandbox` — "Can the shell process be wrapped in the kernel?" macOS Seatbelt and Linux bubblewrap.
 *
 * It used to be one type, and kernel availability turned **both** off, so on non-macOS even the path
 * decision vanished entirely (`PathBoundaryPolicy` allowed when `sandbox === undefined`). Two docs
 * described the opposite, which the 2026-09-13 audit revealed.
 *
 * **Splitting the type is itself the defense**: code that read `sessionSandbox !== undefined` as
 * "the kernel exists" (the old boundary-owner check in `persistent-registry.ts`) now proves kernel presence
 * just by holding the value. `SandboxSpec` has no `backend`, so putting it here is a compile error;
 * the type catches it in place of a reviewer's eye.
 */
export type KernelSandbox =
  | { readonly backend: "macos-seatbelt"; readonly spec: SandboxSpec }
  | {
      readonly backend: "linux-bwrap";
      readonly tools: LinuxSandboxTools;
      /**
       * An existing folder for the files the sandbox is started with (`DataLayout.sandboxFilesDir`). Required, with no
       * fallback: in a place some session may write, a running shell could change the next one's filter (spec PM-35).
       */
      readonly launchFilesDir: string;
      readonly spec: SandboxSpec;
    };

/**
 * Absolute paths of the Linux helpers, found once by detection (`platform/sandbox/availability.ts`) and carried
 * with the kernel value so the spawner never searches `PATH` itself.
 */
export type LinuxSandboxTools = {
  readonly bwrap: string;
  readonly slirp4netns: string;
  /**
   * Optional: only a one-off run's kernel pipes need it (`spawnSandboxed` with `outputKind: "pipe"` makes a
   * FIFO per stream). Its absence does not make the sandbox unavailable — that start fails by itself, loudly.
   */
  readonly mkfifo?: string;
  /**
   * Optional: sponge's own shell never uses it. Claude Code's Linux sandbox needs it for its network proxy and
   * refuses to start without it, so the claudecode provider hands that sandbox its settings only when this is set
   * (T-176 F-2). Its absence does not make the sandbox unavailable.
   */
  readonly socat?: string;
};

/**
 * The kernel mechanism that enforces a `SandboxSpec` on the shell. A closed set: the two places that
 * know a backend's mechanics (`core/security/bwrap-plan.ts` with `sandbox-wrap.ts`, and
 * `platform/sandbox/spawn-sandboxed.ts`) switch on it exhaustively, so a new member is a compile error there.
 * Everyone else only reads it (logs) or looks up what the backend can do in `KERNEL_CAPABILITIES`
 * (`core/security/kernel-capabilities.ts`).
 */
export type SandboxBackend = "macos-seatbelt" | "linux-bwrap";

/**
 * Whether kernel isolation is available.
 *
 * Detection failure is expressed as a value, not an exception. If a caller gets `unavailable`, bash
 * must not be exposed, and the failure reason must be recorded in the log.
 */
export type SandboxAvailability =
  | { readonly kind: "available"; readonly backend: "macos-seatbelt" }
  | { readonly kind: "available"; readonly backend: "linux-bwrap"; readonly tools: LinuxSandboxTools }
  | { readonly kind: "unavailable"; readonly reason: string };
