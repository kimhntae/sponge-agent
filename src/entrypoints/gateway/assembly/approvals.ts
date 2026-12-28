/**
 * entrypoints/gateway/assembly/approvals.ts
 *
 * Assembly 5: bash shell manager, out-of-project path approval router, approval/bypass stores,
 * bash gate, and `claimedByChannel`. The session executor receives and uses them.
 * Waiting cell: `gateway` (approval surface 2: read with `get()` **when an approval request arrives**;
 * gateway-core fills it) · `sessionExecutor` (the `/grants` list's "not applied" marks: read with `require()` **when a
 * list is asked for**; session-executor fills it) · Filling cells: none.
 *
 * Approval requests happen only during real tool calls (LLM runs), so the startup e2e cannot reach them.
 * `TC-SANDBOX-04` covers consumption of the `gateway` cell. `claimedByChannel` is derived from every channel
 * descriptor of the build (`adapters/channels/descriptors.ts`), so a new channel is covered by registering it.
 */
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { PersistentShellManager } from "../../../adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../adapters/tools/bash/permission-gate.js";
import { createApprovalRouter } from "../../../app/security/approval-router.js";
import { PathGrantStore } from "../../../app/security/path-grant-store.js";
import { BrowserGrantStore, combineGrantAdmins } from "../../../app/security/browser-grant-store.js";
import { SessionBypassStore } from "../../../app/security/session-bypass-store.js";
import { hasSessionApprovalSurface } from "../../../contracts/channels/capabilities.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../adapters/channels/descriptors.js";
import { claimedByAnyChannel } from "../../../core/routing/channel-ownership.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { ChannelsAndCron } from "./channels-cron.js";
import type { GatewayCells } from "./cells.js";

export function assembleApprovals(
  deps: Pick<Foundation, "logger" | "gatewayWorkingDir"> &
    Partial<Pick<Foundation, "wakeSignal" | "developerTools" | "agentTemp">> &
    Pick<State, "projectStore" | "webGrantStore"> &
    Pick<ChannelsAndCron, "channels">,
  cells: Pick<GatewayCells, "gateway" | "sessionExecutor">,
) {
  const { logger, gatewayWorkingDir, projectStore, webGrantStore, channels, wakeSignal, developerTools, agentTemp } = deps;

  // Bash: a PersistentShell per sessionKey. shellManager owns the shell lifecycle (idle eviction, LRU).
  // gatewayWorkingDir is already computed above (in the security bundle assembly); it is not recomputed here.
  // The command time limit counts awake time only, like the run and web timeouts (T-1278).
  const shellManager = new PersistentShellManager({
    workingDir: gatewayWorkingDir,
    logger,
    ...(wakeSignal ? { awakeTimer: wakeSignal } : {}),
    ...(developerTools?.gitDir ? { gitDir: developerTools.gitDir } : {}),
    ...(agentTemp ? { agentTemp } : {}),
  });

  // One bash policy: automatic inside the project folder, owner approval outside.
  // Approval uses the file tools' `approvalRouter` (Telegram buttons / CLI dialog); no surface means denied.
  // No mode to choose: the retired `bash.mode` (allow/confirm/readonly) is gone; see the bashGate warning.

  /**
   * The **only** router for approving paths outside the project (Phase B D-B4, spec PM-05·PM-11).
   * File tools, bash, and claudecode (MCP) all use this single instance.
   * Telegram sessions get inline buttons, CLI/WS get a dialog tied to the run, and others (cron, etc.) have
   * no surface and are denied. The session key carries the routing information, including the forum topic,
   * which is restored here.
   */
  const approvalRouter = createApprovalRouter({
    logger: logger.child({ component: "approval" }),
    surfaces: [
      // Each surface gets the router's deadline signal; on timeout it closes its window (T-298).
      (request, ctx, signal) => {
        if (ctx.channelType !== "telegram") return undefined;
        const adapter = channels.get("telegram");
        return hasSessionApprovalSurface(adapter)
          ? adapter.requestApprovalForSession(ctx.sessionKey, request, signal)
          : undefined;
      },
      (request, ctx, signal) => {
        // The gateway is created later, so it is read when an approval request arrives (after assembly).
        // The session key lets every CLI window of the session show the dialog; the first answer decides (T-234).
        const gateway = cells.gateway.get();
        return ctx.runId && gateway
          ? gateway.pushApprovalToRun(ctx.runId, randomUUID(), request, ctx.sessionKey, signal)
          : undefined;
      },
    ],
  });

  /**
   * Session and persistent approval store. The persistent grants live in the state folder's `project.json`
   * (only sponge writes it; sealed zone, spec WM-02).
   */
  const grantStore = new PathGrantStore({
    manifests: projectStore,
    // `/grants` marks the grants the boundary leaves out (T-1246). The executor is built later, so the cell is
    // read only when a list is asked for, never during assembly.
    notApplied: (sessionKey) => cells.sessionExecutor.require("sessionExecutor").notAppliedGrants(sessionKey),
    logger: logger.child({ component: "grants" }),
  });
  /**
   * Site approvals of the project browser (spec PM-26, T-046): persistent ones in the same `project.json`
   * (`browserGrants`). `/grants` and the session end see these, the path grants and the web address approvals
   * (spec PM-33, `webGrantStore`) through one admin (`grantAdmin`).
   */
  const browserGrantStore = new BrowserGrantStore({
    manifests: projectStore,
    logger: logger.child({ component: "browser-grants" }),
  });
  const grantAdmin = combineGrantAdmins(grantStore, browserGrantStore, webGrantStore);
  /**
   * State of `/bypass on|off` (spec PM-14). It lives in session memory only; no persistence (decision C).
   */
  const bypassStore = new SessionBypassStore();
  // Outside-path approval goes through `requestPathApproval` on the session context (Phase B D-B4),
  // the same router as the file tools; the gate itself takes no approval callback.
  const bashGate = new BashPermissionGate({
    logger,
    // Base for expanding `~` and `$HOME` in the literal-path scan (project-fs-boundary D-A4).
    homeDir: homedir(),
  });

  /**
   * Whether a channel other than WS owns this session key. The session executor uses it to decide
   * whether WS and CLI get 1:1 trust. Every descriptor counts, including channels that are switched off.
   */
  const claimedByChannel = (sessionKey: string): boolean => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey);

  return { shellManager, approvalRouter, grantStore, browserGrantStore, grantAdmin, bypassStore, bashGate, claimedByChannel };
}

export type Approvals = ReturnType<typeof assembleApprovals>;
