import { boundaryDenyHint, boundaryHintAfterApproval } from "../../../core/security/boundary-guidance.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { ChannelContext } from "../../../contracts/channels/adapter.js";
import type { SkeletonGuard } from "../../../contracts/projects/skeleton-guard.js";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import type { Tool, ToolCallHooks } from "../../../contracts/tools/registry.js";
import { PROBE_RESULT } from "../probe-result.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { childProcessEnv, secretNamesToClear } from "../../../platform/config/env.js";
import { narrowShellEnv } from "../../../core/security/shell-env.js";
import type { PermissionGate } from "../../../contracts/permission/types.js";
import type { PersistentShellManager } from "./persistent-shell-manager.js";
import { BashInputSchema } from "../../../contracts/tools/bash-input.js";
import { formatOutput, STOP_UNCONFIRMED_MARK, StopUnconfirmedError } from "./shared.js";
import { defineTool, implementTool, type ToolInput } from "../define-tool.js";
import { newStrayTopLevelFiles, renderStrayFileNotice } from "../../../core/projects/workspace-rules.js";
import { extendKernelForOnce } from "./one-shot.js";
import { SandboxRefusedError } from "../../../platform/sandbox/spawn-sandboxed.js";
import type { BwrapUnsupported } from "../../../core/security/bwrap-plan.js";
import { followProbeShell } from "../../../core/cron/probe-shell-position.js";
import type { BashGateInput } from "./permission-gate.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { AuthorizeWebAddresses } from "../../../contracts/security/web-grants.js";
import { shellWebAddresses } from "../../../core/security/shell-web-addresses.js";
import { WEB_APPROVAL_UNSAVED, webAddressRefusalText } from "../web-address-refusal.js";

const DEFAULT_SESSION_KEY = "default";
const DEFAULT_TIMEOUT = 30_000;

/**
 * Tells the model that the shell restarted due to a boundary change — explains why earlier cd and export
 * are gone, and that a server it left running in the background is too. The folder-access guide quotes this line.
 */
const BOUNDARY_RESTART_NOTICE =
  "[shell restarted — the access boundary changed, so cwd and environment variables were reset and background processes started in the old shell were ended]";
/** The same for a shell replaced because the owner turned off a skill whose keys it may hold. */
const WITHDRAWN_RESTART_NOTICE =
  "[shell restarted — a skill was turned off and its environment variables were taken out, so cwd and environment variables were reset and background processes started in the old shell were ended]";
/**
 * The same for a shell that ended: a stop or a time limit ends the shell (spec PM-34), and so does `exit`. It goes on
 * the next result, where the new shell is a fact.
 */
const ENDED_RESTART_NOTICE =
  "[shell restarted — the previous shell ended (stopped, timed out, or exited), so cwd and environment variables were reset]";
/** The same for a live shell the manager closed because it was idle or over the shell limit. */
const CLOSED_RESTART_NOTICE =
  "[shell restarted — the previous shell was closed after being unused, so cwd and environment variables were reset]";
/** A "once"-approved command runs in a separate process — it has no persistent shell state. */
const ONE_SHOT_NOTICE = "[approved once — this command ran in a separate shell (without the persistent shell's environment variables and functions)]";
/**
 * What the model is told when the kernel cannot express this session's boundary (bubblewrap — design D4·D7).
 * Nothing ran. Each names what would make the shell available again, so the model can ask or switch tools
 * instead of retrying the same command.
 */
function sandboxRefusalText(detail: BwrapUnsupported): string {
  switch (detail.reason) {
    case "bypass":
      return "[DENIED by the shell sandbox: bypass is on, and the Linux sandbox cannot enforce bypass's protected-path rules — the shell is unavailable while bypass is on. Turn bypass off, or use the file tools.]";
    case "missing-protected-path":
      return `[DENIED by the shell sandbox: ${detail.path} is missing, and the Linux sandbox can only protect it while it exists — the shell is unavailable in this session until that file is restored. The file tools still work.]`;
    case "unsupported-arch":
      return `[DENIED by the shell sandbox: no network filter exists for this machine's architecture (${detail.arch}), so the shell is unavailable in sessions without network access.]`;
    case "too-many-entries":
      return `[DENIED by the shell sandbox: ${detail.path} has too many entries (${detail.entries}) for the Linux sandbox to protect the files in it — the shell is unavailable in this session. The file tools still work.]`;
    default: {
      const unreachable: never = detail;
      return String(unreachable);
    }
  }
}

/**
 * Appended when the gate left a hard rule to the kernel (T-1109, user decision 7) and the command failed with the
 * kernel's refusal: the sentence the gate used to refuse with, so the model can tell the user why instead of
 * retrying. A success, or a failure with other text, gets nothing — the guessed path may not be what failed.
 * Whether the text is a refusal is the gate's call (`kernelRefusalSeen`): the wording depends on the backend.
 */
function kernelRefusalNotice(
  left: KernelRefusal | undefined,
  exitCode: number,
  stdout: string,
  stderr: string,
): string {
  if (left === undefined || exitCode === 0) return "";
  return left.seen(`${stdout}\n${stderr}`) ? `\n${left.notice}` : "";
}
type KernelRefusal = { readonly notice: string; readonly seen: (output: string) => boolean };

export const BASH_TOOL_DEFINITION = defineTool("bash", MODEL_COPY.tools.bash, BashInputSchema, {
  mutates: true,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

type BashCall = ToolInput<typeof BASH_TOOL_DEFINITION>;

export type BashToolOptions = {
  manager: PersistentShellManager;
  /**
   * The gate contract, not the class — the tool only calls `checkTool`; tests may pass a stub.
   * Required: the gate is the one owner of path boundaries (tier judgment, outside-path approval), so a
   * shell without it cannot be expressed.
   */
  permissionGate: PermissionGate<BashGateInput>;
  /** Base for relative path resolution — the shell cwd. */
  workingDir: string;
  /** Isolation key — one shell per sessionKey. Defaults to "default". */
  sessionKey?: string;
  /**
   * The session's (= project's) **kernel** boundary, as a getter (Phase B D-B7). Required, and it always
   * returns a `KernelSandbox` — not a `SandboxSpec` — because the value's presence must itself be proof that
   * this shell actually runs inside the kernel.
   *
   * The tool is assembled once per session, but the boundary changes with grants and manifests.
   * Holding a fixed value would keep the shell on the old profile even after approval (observed S3·S7).
   * The getter is called on every execution, and the manager restarts a shell whose fingerprint changed.
   */
  getSessionKernel: () => KernelSandbox;
  /** Live session context provider — gives the permission gate current state instead of a hardcoded one. */
  getChannelContext?: () => ChannelContext;
  /**
   * Returns the file names **directly under** the project folder. When present, it is called before and
   * after each command to report newly created files at the end of the result (spec WM-03 — in the shell,
   * files directly underneath are reported rather than blocked). Hooks cannot change tool results,
   * so this is done here.
   */
  listTopLevelFiles?: () => readonly string[];
  /**
   * The after-command skeleton check (T-1741): brought up to date right before each command that passed the gate,
   * and asked after it, on every way the command ends, to put back what the command removed or moved — whatever
   * the command's shape, so it backs the string reading of the skeleton guard. Its line goes last in the result.
   * Absent where the session has no project skeleton to keep.
   */
  skeletonGuard?: SkeletonGuard;
  /**
   * Env var names this session's enabled skills declared with `requires.env`. The shell keeps those even
   * when they are sponge secrets, so a skill that needs a key still works; every other secret is left out
   * of the shell's environment. Called on every execution, since the session's skills can change.
   * Without it (or when it fails) the shell gets no secret at all.
   */
  getSkillEnvNames?: () => Promise<ReadonlySet<string>>;
  /**
   * Env var names to take out of the shell because the owner turned off the bundled skill that asked for them. Unlike
   * sponge's own secrets these are the user's variables, which the shell otherwise passes through, so not keeping
   * them is not enough. A shell already running with one of them is started again. Called on every execution.
   */
  getWithdrawnEnvNames?: () => Promise<ReadonlySet<string>>;
  /**
   * Asks before a command that names a web address which first appeared after web text was read (spec PM-33), bound to
   * the session by `registrations.ts`. Asked before the path gate: a refused address leaves nothing to approve.
   */
  authorizeAddresses?: AuthorizeWebAddresses;
  logger?: StructuredLogger;
};

/**
 * The bash tool, backed by a PersistentShellManager. Asks the permission gate, then delegates to the
 * sessionKey-scoped persistent shell, which runs inside the session's kernel boundary.
 */
class PersistentBashTool {
  private readonly manager: PersistentShellManager;
  private readonly permissionGate: PermissionGate<BashGateInput>;
  private readonly workingDir: string;
  private readonly sessionKey: string;
  private readonly getSessionKernel: () => KernelSandbox;
  private readonly getChannelContext: (() => ChannelContext) | undefined;
  private readonly listTopLevelFiles: (() => readonly string[]) | undefined;
  private readonly skeletonGuard: SkeletonGuard | undefined;
  private readonly getSkillEnvNames: (() => Promise<ReadonlySet<string>>) | undefined;
  private readonly getWithdrawnEnvNames: (() => Promise<ReadonlySet<string>>) | undefined;
  private readonly authorizeAddresses: AuthorizeWebAddresses | undefined;
  private readonly logger: StructuredLogger | undefined;
  /** The pre-check's guessed shell folder, per check run (`executeProbe`). Never read by a real run. */
  private probePosition: { readonly runId: string; readonly cwd: string | undefined } | undefined;

  constructor(options: BashToolOptions) {
    this.manager = options.manager;
    this.permissionGate = options.permissionGate;
    this.workingDir = options.workingDir;
    this.sessionKey = options.sessionKey ?? DEFAULT_SESSION_KEY;
    this.getSessionKernel = options.getSessionKernel;
    this.getChannelContext = options.getChannelContext;
    this.listTopLevelFiles = options.listTopLevelFiles;
    this.skeletonGuard = options.skeletonGuard;
    this.getSkillEnvNames = options.getSkillEnvNames;
    this.getWithdrawnEnvNames = options.getWithdrawnEnvNames;
    this.authorizeAddresses = options.authorizeAddresses;
    this.logger = options.logger;
  }

  /**
   * The shell's env and the secret names its login profile must not bring back, both from the same `keep`
   * (the enabled skills' `requires.env`), so the two never disagree. A failed lookup keeps nothing.
   * A boundary with narrowed reads (a session that is not the live owner's) gets an allowlist on top
   * (`narrowShellEnv`); the persistent shell and the one-shot shell both take this env. `withdrawnEnv` (a turned-off
   * skill's keys) is already out of both values; it is returned so the manager can tell a shell started before that.
   */
  private async childEnv(
    kernel: KernelSandbox,
  ): Promise<{ env: NodeJS.ProcessEnv; clearSecretsAfterStartup: string[]; withdrawnEnv: ReadonlySet<string> }> {
    const keep = await this.skillKeep();
    const withdrawnEnv = await this.skillWithdrawn();
    const env = childProcessEnv(keep);
    for (const name of withdrawnEnv) delete env[name];
    return {
      env: kernel.spec.narrowRead === null ? env : narrowShellEnv(env, keep),
      clearSecretsAfterStartup: [...new Set([...secretNamesToClear(keep), ...withdrawnEnv])],
      withdrawnEnv,
    };
  }

  /** A failed lookup must not block the command, so it withdraws nothing and is logged. */
  private async skillWithdrawn(): Promise<ReadonlySet<string>> {
    if (!this.getWithdrawnEnvNames) return new Set();
    try {
      return await this.getWithdrawnEnvNames();
    } catch (err) {
      this.logger?.warn("bash.env.withdrawn_keys_failed", { sessionKey: this.sessionKey, message: errorMessage(err) });
      return new Set();
    }
  }

  /**
   * The environment for this execution's shell: no sponge secrets except the ones this session's
   * skills declared. A failed skill lookup must not block the command, and it must not open the secrets
   * either, so it falls back to keeping none.
   */
  private async skillKeep(): Promise<ReadonlySet<string>> {
    if (!this.getSkillEnvNames) return new Set();
    try {
      return await this.getSkillEnvNames();
    } catch (err) {
      this.logger?.warn("bash.env.skill_keys_failed", {
        sessionKey: this.sessionKey,
        message: errorMessage(err),
      });
      return new Set();
    }
  }

  async execute(input: BashCall, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    const { command, timeout } = input;
    const uses = this.authorizeAddresses === undefined ? [] : shellWebAddresses(command);
    if (this.authorizeAddresses === undefined || uses.length === 0) return this.run(command, timeout, signal, hooks);
    // The command's own time limit starts when it runs, so waiting for the answer here does not use it up.
    const outcome = await this.authorizeAddresses({ toolName: "bash", uses, command });
    if (!outcome.ok) {
      this.logger?.info("bash.web_address.denied", { sessionKey: this.sessionKey, reason: outcome.reason });
      hooks?.onDenied?.({ layer: "bash-permission" });
      return `[DENIED: ${webAddressRefusalText(outcome)}]`;
    }
    const output = await this.run(command, timeout, signal, hooks);
    return outcome.unsaved ? `[${WEB_APPROVAL_UNSAVED}]\n${output}` : output;
  }

  /**
   * Pre-check run (cron registration): the path gate only — the same `checkGate` the real run uses, so
   * the check refuses exactly what the run would refuse, with the same sentence. Nothing else runs: no
   * shell, no one-shot process. A passing command gets the dry-run marker.
   *
   * One addition the real run does not need: the gate does not place relative paths (T-071) because the kernel
   * refuses those writes, and the check runs no kernel. So the check guesses the shell folder and hands the
   * relative write targets, resolved, to the same gate (`followProbeShell`, `probeWriteTargets`).
   */
  async executeProbe(input: BashCall, _signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    const { command, timeout } = input;
    const ctx = this.getChannelContext?.();
    const step = followProbeShell(command, this.probePositionFor(ctx?.runId));
    if (ctx?.runId !== undefined) this.probePosition = { runId: ctx.runId, cwd: step.cwd };
    const gate = await this.checkGate(command, timeout, hooks, step.writeTargets);
    return "denied" in gate ? gate.denied : PROBE_RESULT;
  }

  /**
   * Where the check's shell is guessed to be before this call: the folder a real scheduled shell starts in
   * (`workingDir`, the same value the shell is created with), moved by the earlier calls of the same check run.
   * A new run id starts over, and a call without one is not tied to earlier calls. Two overlapping check runs
   * on one session key alternate the run id, so each may start over — an accepted limit of the guess
   * (`core/cron/probe-shell-position.ts`).
   */
  private probePositionFor(runId: string | undefined): string | undefined {
    if (runId !== undefined && this.probePosition?.runId === runId) return this.probePosition.cwd;
    return this.workingDir;
  }

  /**
   * The permission gate's verdict for one command — shared by the real run and the pre-check, so both
   * see the same decision. A refusal is reported to `hooks.onDenied` (layer and path rule) and returned
   * as the refusal sentence.
   */
  private async checkGate(
    command: string,
    timeout: number | undefined,
    hooks: ToolCallHooks | undefined,
    probeWriteTargets?: readonly string[],
    leaveToKernel?: KernelSandbox["backend"],
  ): Promise<
    | { readonly denied: string }
    | {
        readonly oneShotWritePaths: readonly string[] | undefined;
        readonly kernelRefusal: KernelRefusal | undefined;
        /** The run this verdict is for. */
        readonly runId: string | undefined;
      }
  > {
    // Uses the real session context when present; otherwise a deny-safe default (isOwner:false).
    const ctx: ChannelContext = this.getChannelContext?.() ?? {
      channelId: this.sessionKey,
      channelType: "cli" as const,
      sessionKey: this.sessionKey,
      isOwner: false,
    };
    // Only the pre-check passes write targets; a real run's gate input is the command (and timeout) alone.
    const gateInput: BashGateInput & { timeout?: number } = {
      command,
      ...(timeout === undefined ? {} : { timeout }),
      ...(probeWriteTargets && probeWriteTargets.length > 0 ? { probeWriteTargets } : {}),
      ...(leaveToKernel === undefined ? {} : { leaveToKernel }),
    };
    const result = await this.permissionGate.checkTool(BASH_TOOL_DEFINITION, gateInput, ctx);
    if (result.verdict === "allow") {
      const { kernelRefusalNotice: notice, kernelRefusalSeen: seen } = result;
      return {
        oneShotWritePaths: result.oneShotWritePaths,
        kernelRefusal: notice !== undefined && seen !== undefined ? { notice, seen } : undefined,
        runId: ctx.runId,
      };
    }
    this.logger?.info("bash.permission.denied", { command, sessionKey: this.sessionKey });
    hooks?.onDenied?.(
      result.rule === undefined ? { layer: "bash-permission" } : { layer: "bash-permission", rule: result.rule },
    );
    // For the owner session (which can be asked about outside paths), append the home path and
    // alternatives — not included in output shown to third parties, and not after the user's own answer
    // in the approval window (`boundaryHintAfterApproval`).
    const hint =
      ctx.isOwner && ctx.workspaceRoot && ctx.pathGrants?.outsideAskable === true && boundaryHintAfterApproval(result.approval)
        ? boundaryDenyHint(ctx.workspaceRoot, result.rule)
        : "";
    return { denied: `[DENIED by permission mode: ${result.reason}${hint}]` };
  }

  /**
   * The line saying this session's shell is a new one, or nothing. Taken only when a command's output is returned: a
   * command that was stopped or failed carries no such line, so the next result still has to say it. One line at most.
   */
  private takeRestartNotice(): string {
    const ended = this.manager.consumeEndedRestart(this.sessionKey);
    const closed = this.manager.consumeClosedRestart(this.sessionKey);
    if (this.manager.consumeBoundaryRestart(this.sessionKey)) return `${BOUNDARY_RESTART_NOTICE}\n`;
    if (this.manager.consumeWithdrawnRestart(this.sessionKey)) return `${WITHDRAWN_RESTART_NOTICE}\n`;
    if (ended) return `${ENDED_RESTART_NOTICE}\n`;
    return closed ? `${CLOSED_RESTART_NOTICE}\n` : "";
  }

  private async run(
    command: string,
    timeout: number | undefined,
    signal: AbortSignal,
    hooks?: ToolCallHooks,
  ): Promise<string> {
    // Permission check. A real run leaves to the kernel the hard rules its backend enforces (T-1109); the
    // backend is fixed for the registry's life, so reading it before approval is safe.
    const gate = await this.checkGate(command, timeout, hooks, undefined, this.getSessionKernel().backend);
    if ("denied" in gate) return gate.denied;
    const leftNotice = gate.kernelRefusal;
    const oneShotWritePaths = gate.oneShotWritePaths;
    // Read the boundary **after** approval (which records grants) — the grant just approved applies
    // to the kernel from this command on.
    // The gate owns path boundaries (tier judgment or outside-path approval); the tool layer does not
    // block again after approval, or the approval would be a lie (spec PM-07).
    const kernel = this.getSessionKernel();

    const filesBefore = this.listTopLevelFiles?.();
    // Taken after the gate: a refused command ran nothing, so there is nothing to check.
    const skeletonCheck = this.skeletonGuard?.beforeCommand(gate.runId);
    const skeletonNotice = (): string => {
      const line = skeletonCheck?.afterCommand() ?? "";
      return line === "" ? "" : `\n${line}`;
    };
    const strayNotice = (): string => {
      if (filesBefore === undefined || this.listTopLevelFiles === undefined) return "";
      const created = newStrayTopLevelFiles(filesBefore, this.listTopLevelFiles());
      return created.length > 0 ? `\n${renderStrayFileNotice(created)}` : "";
    };

    const startedAt = Date.now();
    this.logger?.info("bash.exec.start", { command, sessionKey: this.sessionKey });

    try {
      const { env, clearSecretsAfterStartup, withdrawnEnv } = await this.childEnv(kernel);
      const shell = this.manager.getOrCreate(this.sessionKey, {
        workingDir: this.workingDir,
        kernel,
        env,
        clearSecretsAfterStartup,
        ...(withdrawnEnv.size > 0 ? { withdrawnEnv } : {}),
      });
      const onceWritePaths = oneShotWritePaths ?? [];
      const widenWrite = onceWritePaths.length > 0;
      if (widenWrite) {
        // Run only this command with the widened profile; the persistent shell's boundary is not widened
        // (D-B7): a "once" approval widens writes for this command alone.
        const onceKernel = extendKernelForOnce(kernel, onceWritePaths);
        const output = await this.manager.runOnce(onceKernel, command, {
          cwd: shell.cwd,
          timeoutMs: timeout ?? DEFAULT_TIMEOUT,
          signal,
          env,
        });
        this.logger?.info("bash.exec.done", {
          exitCode: output.exitCode,
          durationMs: Date.now() - startedAt,
          sessionKey: this.sessionKey,
          oneShot: true,
        });
        // The skeleton is put back before the top-level listing, so a restored file is never reported as new.
        const restoredNotice = skeletonNotice();
        return (
          this.takeRestartNotice() +
          `${ONE_SHOT_NOTICE}\n` +
          formatOutput(output.stdout, output.stderr, output.exitCode, output.cwd) +
          strayNotice() +
          kernelRefusalNotice(leftNotice, output.exitCode, output.stdout, output.stderr) +
          restoredNotice
        );
      }
      const output = await shell.execute(command, timeout ?? DEFAULT_TIMEOUT, signal);
      this.logger?.info("bash.exec.done", {
        exitCode: output.exitCode,
        durationMs: Date.now() - startedAt,
        sessionKey: this.sessionKey,
      });
      const restoredNotice = skeletonNotice();
      return (
        this.takeRestartNotice() +
        formatOutput(output.stdout, output.stderr, output.exitCode, output.cwd) +
        strayNotice() +
        kernelRefusalNotice(leftNotice, output.exitCode, output.stdout, output.stderr) +
        restoredNotice
      );
    } catch (thrown) {
      const unconfirmed = thrown instanceof StopUnconfirmedError;
      const err: unknown = unconfirmed ? thrown.stopped : thrown;
      const unconfirmedNotice = unconfirmed ? `\n${STOP_UNCONFIRMED_MARK}` : "";
      // A command cut short may still have removed skeleton entries, so every way out is checked too.
      if (err instanceof DOMException && err.name === "AbortError") {
        return `[ABORTED]${unconfirmedNotice}${skeletonNotice()}`;
      }
      if (err instanceof SandboxRefusedError) {
        this.logger?.warn("bash.sandbox.refused", { reason: err.detail.reason, sessionKey: this.sessionKey });
        return sandboxRefusalText(err.detail) + skeletonNotice();
      }
      const message = errorMessage(err);
      this.logger?.error("bash.exec.error", { command, message, sessionKey: this.sessionKey });
      return `[EXECUTION ERROR: ${message}]${unconfirmedNotice}${skeletonNotice()}`;
    }
  }
}

export function createBashTool(options: BashToolOptions): Tool {
  const bash = new PersistentBashTool(options);
  return implementTool(BASH_TOOL_DEFINITION, {
    execute: (input, signal, hooks) => bash.execute(input, signal, hooks),
    executeProbe: (input, signal, hooks) => bash.executeProbe(input, signal, hooks),
  });
}
