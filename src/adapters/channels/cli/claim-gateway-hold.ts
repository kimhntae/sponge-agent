/**
 * Keeps the Gateway down while the wizard's owner-claim step polls the bot token, and brings it back once (T-1847).
 *
 * Telegram lets one process poll a token. A running Gateway's polling supervisor takes the token back from the claim
 * within seconds, and a code sent meanwhile reaches the Gateway as a plain message. So the step stops the Gateway
 * before its first poll and restarts it when the step is left, however it is left.
 *
 * The order is what this object guarantees:
 * - `pause()` asks the port once per hold. A Gateway that did not stop leaves nothing held, so the next `pause()`
 *   (a retry) asks again.
 * - `resume()` starts after that pause has settled **and** after the last claim attempt has stopped polling, and only
 *   when the pause stopped something. It returns the same promise until the next pause. It does not reject: the port
 *   never does, and neither does the end of a claim attempt.
 * - `settled()` is what the wizard's end and the run-mode apply wait for. While the step is mounted (`enter()` until
 *   its `resume()`), that is the resume the step's unmount starts — React may run that cleanup only after
 *   `unmount()` returns, and only the step knows when its claim bot stopped polling.
 */
import type { OwnerClaimPause, SetupGatewayPort } from "../../../core/setup/run-mode.js";

export interface ClaimGatewayHold {
  /** The owner-claim step is mounted: `settled()` now waits for its `resume()`. */
  enter(): void;
  pause(): Promise<OwnerClaimPause>;
  /** @param claimEnded When the last claim attempt has stopped polling, read when the resume runs. */
  resume(claimEnded?: () => Promise<void>): Promise<void>;
  /** Settles once no step holds the Gateway down and its restart has finished. Never rejects. */
  settled(): Promise<void>;
}

export function createClaimGatewayHold(
  port: Pick<SetupGatewayPort, "pauseForOwnerClaim" | "resumeAfterOwnerClaim">,
): ClaimGatewayHold {
  let pausing: Promise<OwnerClaimPause> | undefined;
  let resuming: Promise<void> = Promise.resolve();
  let entered: { readonly left: Promise<void>; readonly leave: (resumed: Promise<void>) => void } | undefined;

  const resume = (claimEnded?: () => Promise<void>): Promise<void> => {
    const held = pausing;
    if (held !== undefined) {
      pausing = undefined;
      resuming = (async () => {
        const result = await held;
        if (result.status !== "stopped") return;
        // The claim bot must have stopped polling first, or the restarted Gateway and the claim fight over the token.
        await claimEnded?.();
        await port.resumeAfterOwnerClaim();
      })();
    }
    entered?.leave(resuming);
    entered = undefined;
    return resuming;
  };

  return {
    enter: () => {
      if (entered !== undefined) return;
      let leave: (resumed: Promise<void>) => void = () => undefined;
      const left = new Promise<void>((resolve) => {
        leave = resolve;
      });
      entered = { left, leave };
    },
    pause: () => {
      if (pausing !== undefined) return pausing;
      const after = resuming;
      const current: Promise<OwnerClaimPause> = after.then(() => port.pauseForOwnerClaim());
      pausing = current;
      void current.then((result) => {
        // A Gateway that did not stop is not held: a retry asks again.
        if (result.status === "stuck" && pausing === current) pausing = undefined;
      });
      return current;
    },
    resume,
    settled: () => entered?.left ?? resuming,
  };
}
