/**
 * app/projects/user-profile-verifier.ts
 *
 * The verifier `user_profile_update` asks before it writes one of the two short free-text slots
 * without an approval window (spec PM-20): one model call that answers whether the value would make
 * the agent ask the user less, or carries an instruction.
 *
 * It is a **second line**. The first is structure — which slots need approval, and how short these
 * two are (`core/projects/user-profile.ts`). The verifier itself reads the suspicious text, so it is
 * a target too; that is why its answer can only ever *add* an approval window, never remove one, and
 * why everything short of a clean `ok` counts as `suspect`.
 *
 * - **One call, no tools** (`callOneShotLlm`): the model that judges cannot run anything.
 * - **No retry here**: a failed call throws, and the tool raises the change to the approval window.
 * - **Billed to the calling conversation's project** under a key of its own (like `distill`), so the
 *   cost shows in that project's usage and the call never shares the conversation's session id.
 * - **Logs carry the slot and the verdict, never the value.**
 *
 * Prompt and answer handling are pure functions in `core/projects/user-profile-verify.ts`.
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import type {
  UserProfileVerdict,
  UserProfileVerifiedSlot,
  UserProfileVerifier,
} from "../../contracts/projects/user-profile.js";
import {
  buildUserProfileVerifyPrompt,
  parseUserProfileVerdict,
  valueBreaksFence,
  type UserProfileVerifyTemplate,
} from "../../core/projects/user-profile-verify.js";
import { storeSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { callOneShotLlm } from "../llm/one-shot-call.js";

/** Rest of the call's key, under the calling conversation's project. */
const VERIFY_SESSION_REST = "user-profile-verify";

export interface LlmUserProfileVerifierDeps {
  readonly executor: AttemptExecutor;
  readonly provider: string;
  readonly model: string;
  readonly template: UserProfileVerifyTemplate;
  readonly logger: StructuredLogger;
}

export class LlmUserProfileVerifier implements UserProfileVerifier {
  constructor(private readonly deps: LlmUserProfileVerifierDeps) {}

  async verify(
    slot: UserProfileVerifiedSlot,
    value: string,
    sessionKey: StoreSessionKey,
    signal: AbortSignal,
  ): Promise<UserProfileVerdict> {
    const { logger } = this.deps;
    if (valueBreaksFence(value)) {
      logger.info("user_profile.verifier.verdict", { slot, verdict: "suspect", reason: "fence" });
      return "suspect";
    }
    // No time limit of its own: the tool that asks races this call and aborts `signal` at its limit.
    const result = await callOneShotLlm({
      executor: this.deps.executor,
      provider: this.deps.provider,
      model: this.deps.model,
      prompt: buildUserProfileVerifyPrompt(this.deps.template, slot, value),
      sessionKey: storeSessionKey({ projectId: describeSessionKey(sessionKey).projectId, rest: VERIFY_SESSION_REST }),
      runIdPrefix: "profile-verify",
      signal,
      logger,
      logFields: { slot },
    });
    if (result.kind === "failed") {
      logger.warn("user_profile.verifier.failed", {
        slot,
        provider: this.deps.provider,
        model: this.deps.model,
        aborted: result.reason === "aborted",
        ...(result.reason === "error" ? { error: result.errorName, errorKind: result.errorKind } : {}),
      });
      throw new Error("the user profile verifier call failed");
    }
    if (result.kind === "cut") {
      const { provider, model } = this.deps;
      logger.warn("user_profile.verifier.failed", { slot, provider, model, aborted: false, reason: "cut", why: result.why });
      throw new Error("the user profile verifier call failed");
    }
    const reply = result.text;
    const verdict = parseUserProfileVerdict(reply);
    logger.info("user_profile.verifier.verdict", { slot, verdict });
    return verdict;
  }
}
