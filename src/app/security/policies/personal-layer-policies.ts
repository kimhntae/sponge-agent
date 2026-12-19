/**
 * app/security/policies/personal-layer-policies.ts
 *
 * The personal layer (memory, todo, daily logs) as two policies: who may read it and who may change it.
 * One file because both apply the same personal-layer rule on their own trust axis. Pure in-memory; no IO.
 */
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../../contracts/security/tool-policy.js";
import { touchesPrivateFilePath } from "../../../core/projects/write-guard.js";
import { touchesPrivateFile } from "../../../core/security/project-path-command.js";
import { personalReadAllowed } from "../../../core/projects/personal-layer.js";
import { privateFileLooksWritten, touchesPrivateFileMutation } from "../../../core/security/private-file-write.js";
import { TRUST_CAPABILITIES } from "../../../core/security/trust-capabilities.js";
import { trustOf } from "./session-trust.js";

/**
 * Blocks **reads** of the personal layer (memory, todo, daily logs). One rule, `personalReadAllowed`: only the owner
 * talking live may read it (spec PM-25, PM-15).
 *
 * Two axes both have to hold. If the output can reach a third party (`OutputReach`), reading the personal layer is
 * itself a leak, so it is blocked in every mode (read, write, and delete). If the owner is not the live input
 * (`InputTrust`, a scheduled run), the layer is also withheld: its output goes only to the owner, but the text it
 * fetches can carry hidden instructions to send out what it can read, so it is given no personal memory at all.
 *
 * - A tool-level defense paired with the assembly pipeline not injecting the personal layer (read isolation) and with
 *   the kernel read carve-out (`personalLayerReadDenyPaths`). It stops the LLM from reading files through bash and
 *   leaking them. The first line of defense is `TrustClampPolicy` (capability downgrade); this regex policy is the
 *   second line of defense in depth.
 * - The personal-layer detection regex is owned by core/projects/write-guard (shared with write monitoring).
 *   PROJECT.md is not part of the personal layer, so it is not a blocked target.
 * - An unset value is treated as `NARROWEST_TRUST` (fail-closed).
 */
export class PersonalReadPolicy implements ToolPolicy {
  check(context: PolicyContext): PolicyVerdict {
    const session = trustOf(context);
    if (personalReadAllowed(session)) return "allow";
    // A session whose output reaches the owner alone (a scheduled run) is judged here on **reads only**: a change
    // to a personal-layer file is `PersonalWritePolicy`'s decision, with its own deny reason. A session whose output
    // can reach a third party is refused every mode.
    //
    // A bash command is handed over only when it both has a mutation token (`PersonalWritePolicy` refuses exactly
    // those) and a personal-layer file looks like its write target. So `cat memory.md > /tmp/x` — a read with a
    // redirect elsewhere — stays refused here, told as a read (T-199). The set of refused commands is unchanged:
    // the handover condition only got narrower, and everything it used to hand over is refused downstream.
    const readsOnly = session.reach === "owner-only";
    if (
      context.toolName === "bash" &&
      context.command &&
      touchesPrivateFile(context.command) &&
      !(
        readsOnly &&
        touchesPrivateFileMutation(context.command) &&
        privateFileLooksWritten(context.command)
      )
    ) {
      return "deny";
    }
    // File tools declare their paths as arguments, so judge by path, not by string guessing.
    // Unlike the bash path (above), this has no bypass room: there is no shell to expand anything.
    if (
      context.paths?.some(
        (access) => (!readsOnly || access.mode === "read") && touchesPrivateFilePath(access.path),
      )
    ) {
      return "deny";
    }
    return "allow";
  }
}

/**
 * Blocks **changes** to the personal layer. The axis is `InputTrust`.
 *
 * **Why split from reads**: cron session output goes only to the owner, so reads are safe; but input
 * is re-injected at a later time, so writes are risky. If one policy blocks both, enabling reads for cron
 * also enables writes, and "cron rewrote memory.md overnight" becomes possible.
 * Backups are the only recovery. A wrong read is one wrong answer, while a wrong write erases the memory
 * itself (asymmetry).
 *
 * Only `live-owner` can change the personal layer — the invariant lives in `core/security/trust-capabilities.ts`
 * (`personalWrite`), the same decision the kernel boundary uses, so a new trust axis forces one answer
 * for both lines. Bash detection is a blocklist regex and can be bypassed (second line). The first line:
 * exclude it from the kernel-layer `SandboxSpec` write allowlist.
 */
export class PersonalWritePolicy implements ToolPolicy {
  check(context: PolicyContext): PolicyVerdict {
    if (TRUST_CAPABILITIES[trustOf(context).trust].personalWrite) return "allow";
    if (
      context.toolName === "bash" &&
      context.command &&
      touchesPrivateFileMutation(context.command)
    ) {
      return "deny";
    }
    if (
      context.paths?.some(
        (access) => access.mode !== "read" && touchesPrivateFilePath(access.path),
      )
    ) {
      return "deny";
    }
    return "allow";
  }
}
