/**
 * app/projects/late-bound-distill-port.ts
 *
 * The distill port that the `project_distill` tool receives — it **binds the distillation late**.
 *
 * The gateway decides whether there is a default model only **after** it creates the session executor, and the
 * distillation job is registered on the system job queue only then. Session executor options are frozen
 * at construction time, so the port passed in is one that **looks up the distillation at call time**,
 * not the distillation itself. Capturing the value at construction would leave the tool `unavailable`
 * forever.
 *
 * The distillation behind it is a request to the system job queue: it runs at once even mid-conversation
 * (the tool call is inside the user's run) and joins a distillation of the same project already going.
 * If the tool call is aborted the port stops waiting and reports it; the shared run itself continues
 * under the queue's time limit.
 */
import type { DistillOutcome, ProjectDistillPort } from "../../contracts/projects/distill.js";

export function createLateBoundDistillPort(
  getDistill: () => ((projectId: string) => Promise<DistillOutcome>) | undefined,
): ProjectDistillPort {
  return {
    async distill(projectId, options) {
      const distill = getDistill();
      if (!distill) return { status: "unavailable" };
      const signal = options?.signal;
      if (signal?.aborted) return { status: "failed", reason: "aborted" };
      if (!signal) return distill(projectId);
      let stopListening = (): void => undefined;
      const aborted = new Promise<DistillOutcome>((resolve) => {
        const onAbort = (): void => resolve({ status: "failed", reason: "aborted" });
        signal.addEventListener("abort", onAbort, { once: true });
        stopListening = () => signal.removeEventListener("abort", onAbort);
      });
      try {
        return await Promise.race([distill(projectId), aborted]);
      } finally {
        stopListening();
      }
    },
  };
}
