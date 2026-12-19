import type { RuntimeLike, AutoReplyPipelineLike, PipelineSubmitParams } from "../../contracts/runtime.js";
import { normalizeStoreSessionKey } from "../../core/routing/session-key.js";

// ---------------------------------------------------------------------------
// AutoReplyPipeline
//
// Sits between inbound messages and SpongeAgentRuntime. A message runs at once — a busy session needs
// no holding area here, because the session's CommandLane already runs its runs one at a time in
// arrival order (no cap, same as the CLI). The one thing a caller can ask for is `skipIfBusy`.
// ---------------------------------------------------------------------------

export class AutoReplyPipeline implements AutoReplyPipelineLike {
  constructor(private readonly runtime: RuntimeLike) {}

  /**
   * Submit an inbound message for processing.
   *
   * Returns immediately. The actual agent run happens asynchronously; callers
   * should listen on `runtime.onEvent()` for run lifecycle events.
   */
  submit(params: PipelineSubmitParams): void {
    const { onAccepted, skipIfBusy, onSkipped, ...runParams } = params;

    // Busy means the conversation the seat shows has a run going, from whichever seat started it.
    const shown = skipIfBusy ? this.runtime.getSession(normalizeStoreSessionKey(runParams.sessionKey)) : null;
    if (shown && this.runtime.runStore.hasActiveRunForConversation(shown.sessionId)) {
      onSkipped?.();
      return;
    }

    const result = this.runtime.run(runParams);
    onAccepted?.(result.runId);
  }
}
