/**
 * app/bootstrap/attempt-input.ts
 *
 * The session-derived fields of an `AttemptInput` — what the policy decides with (channel, owner flag, trust,
 * path boundary, kernel, approval window, skill root, working dir).
 *
 * Two places build an attempt input from the session's state: a run (`execute`) and the MCP tool context
 * (`getSessionToolContext`, the claudecode path). A field filled on only one of them would silently fail
 * closed — or open — on that provider alone, so both go through this one function. The caller decides the
 * values (`isOwner` is the run's own decision, recorded at run start, which the MCP side reads back); this
 * decides the shape.
 */
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { AttemptInput } from "../../contracts/execution.js";
import type { SessionTrust } from "../../contracts/projects/context.js";
import type { RequestPathApproval } from "../../contracts/security/approval.js";
import type { KernelSandbox } from "../../contracts/security/sandbox.js";
import type { ResolvedPathBoundary } from "../security/sandbox-resolver.js";

export type SessionAttemptFields = Pick<
  AttemptInput,
  | "channelType"
  | "isOwner"
  | "sessionTrust"
  | "sandbox"
  | "pathGrants"
  | "kernel"
  | "requestPathApproval"
  | "projectSkillsDir"
  | "workingDir"
>;

export function buildAttemptInput(params: {
  channelType: ChannelType;
  isOwner: boolean;
  /** If unset, the policy treats the input as "shared" (fail-closed) — do not fill it in arbitrarily. */
  sessionTrust: SessionTrust | undefined;
  boundary: ResolvedPathBoundary;
  kernel: KernelSandbox | undefined;
  /** Already withheld from a probe run by the caller. */
  requestPathApproval: RequestPathApproval | undefined;
  projectSkillsDir: string | undefined;
  workingDir: string;
}): SessionAttemptFields {
  return {
    channelType: params.channelType,
    isOwner: params.isOwner,
    ...(params.sessionTrust ? { sessionTrust: params.sessionTrust } : {}),
    sandbox: params.boundary.spec,
    pathGrants: params.boundary.grants,
    ...(params.kernel ? { kernel: params.kernel } : {}),
    ...(params.requestPathApproval ? { requestPathApproval: params.requestPathApproval } : {}),
    // Skill write tools declare their paths against this root; unset, policy rejects them (fail-closed).
    ...(params.projectSkillsDir ? { projectSkillsDir: params.projectSkillsDir } : {}),
    workingDir: params.workingDir,
  };
}
