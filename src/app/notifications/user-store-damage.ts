/**
 * app/notifications/user-store-damage.ts
 *
 * Turns what the user-data stores report (`contracts/projects/user-store-problem.ts`) into owner notices
 * (T-1318), by the rule the schedule file (T-1298) and the missed-notification inbox (T-1317) follow:
 *
 * - **A broken file is told every time it is moved aside.** The move happens once per incident by nature —
 *   afterwards the file is gone — so there is nothing to filter.
 * - **An unreadable file is told once per gateway start**, per store, project and file. It is still
 *   unreadable at the next start and cannot hold a "told" mark (writes to it are refused), so this instance —
 *   one per process — is the memory. The mark is set before sending: delivering the notice records it in a
 *   conversation, which may read the very same file again, and that read must not send a second notice.
 *   A broken file that could not be moved aside (`quarantine_failed`, T-1344) follows the same rule: it stays
 *   where it is, is met again at every read, and cannot hold the mark either.
 * - **Entries left out of a file that still reads are told every time their original is copied aside**
 *   (`rejected`, T-1345), like a moved file. The store copies once per incident — the next write drops the entries
 *   from the file — so filtering here would write the same rule twice. A restart before that write copies and tells
 *   again; that is accepted, as for the schedule file (one more copy, nothing lost).
 * - **Reports before `connect` wait.** The stores are built before the channels are attached; what they report
 *   in that window goes out, in order, when the owner notice path is connected.
 *
 * The words come from the Gateway's copy (`entrypoints/gateway/gateway-text.ts` `userStoreDamageLine`), handed
 * in as `format`. Sending is the one owner notice path (`entrypoints/gateway/assembly/out-of-band.ts` `notifyOwnerEverywhere`);
 * this object makes no delivery of its own. A failed send is logged, never thrown into the store that
 * reported — the notice must not change what the store does.
 */
import { errorMessage } from "../../contracts/errors.js";
import type { UserStoreProblem } from "../../contracts/projects/user-store-problem.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/** Sends one owner notice about a project. The owner notice path never rejects; a rejection is logged anyway. */
export type UserStoreDamageSend = (projectId: string, text: string) => Promise<void> | void;

export class UserStoreDamageNotice {
  private send: UserStoreDamageSend | undefined;
  private readonly pending: { projectId: string; text: string }[] = [];
  /** `kind \0 store \0 projectId \0 path` of the unreadable (or not-movable) files already told during this start. */
  private readonly unreadableTold = new Set<string>();

  constructor(
    private readonly deps: {
      /** The owner notice line for one problem. */
      readonly format: (problem: UserStoreProblem) => string;
      readonly logger: StructuredLogger;
    },
  ) {}

  /** The listener handed to the stores. */
  readonly report = (problem: UserStoreProblem): void => {
    if (problem.kind === "unreadable" || problem.kind === "quarantine_failed") {
      const key = [problem.kind, problem.store, problem.projectId, problem.path].join("\0");
      if (this.unreadableTold.has(key)) return;
      this.unreadableTold.add(key);
    }
    const text = this.deps.format(problem);
    if (!this.send) {
      this.pending.push({ projectId: problem.projectId, text });
      return;
    }
    this.deliver(this.send, problem.projectId, text);
  };

  /** Connects the owner notice path and sends what was reported before it. */
  connect(send: UserStoreDamageSend): void {
    this.send = send;
    for (const { projectId, text } of this.pending.splice(0)) this.deliver(send, projectId, text);
  }

  private deliver(send: UserStoreDamageSend, projectId: string, text: string): void {
    const failed = (error: unknown): void => {
      this.deps.logger.warn("user_store.damage_notice.notify_failed", { projectId, error: errorMessage(error) });
    };
    try {
      const sent = send(projectId, text);
      if (sent instanceof Promise) sent.catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}
