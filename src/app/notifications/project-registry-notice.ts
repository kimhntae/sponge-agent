/**
 * app/notifications/project-registry-notice.ts
 *
 * Tells the owner that the project list (`projects.json`) cannot be read (T-1520). While it cannot, the system
 * job queue, retention and the missed-notification inbox see no projects and stop for every one of them; the
 * file is left as it is (it is the user's data), so the owner is the one who can fix it.
 *
 * - **Once per incident.** The store calls `report` on the first read that finds the file unreadable, and again
 *   only after a read that succeeded — so a fresh gateway start with a broken file tells once, and a file that
 *   breaks while running tells once. This object adds no filter of its own.
 * - **Reports before `connect` wait.** The store is built, and read once, before the channels are attached;
 *   what it reports in that window goes out when the owner notice path is connected — the rule the user-data
 *   store notices follow (`user-store-damage.ts`).
 * - **Not about one project.** It goes out on the process-wide owner path (`notifyOwner`, every channel), not a
 *   project's address — the project list belongs to no project.
 *
 * A failed send is logged, never thrown into the store that reported: the notice must not change what it reads.
 */
import { errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/** Sends one line to the owner on every attached channel. */
export type ProjectRegistryNoticeSend = (text: string) => Promise<void> | void;

export class ProjectRegistryNotice {
  private send: ProjectRegistryNoticeSend | undefined;
  private pending = 0;

  constructor(
    private readonly deps: {
      /** The owner notice line; it names the file. */
      readonly text: string;
      readonly logger: StructuredLogger;
    },
  ) {}

  /** The listener handed to the project store. */
  readonly report = (): void => {
    if (!this.send) {
      this.pending += 1;
      return;
    }
    this.deliver(this.send);
  };

  /** Connects the owner notice path and sends what was reported before it. */
  connect(send: ProjectRegistryNoticeSend): void {
    this.send = send;
    for (; this.pending > 0; this.pending -= 1) this.deliver(send);
  }

  private deliver(send: ProjectRegistryNoticeSend): void {
    const failed = (error: unknown): void => {
      this.deps.logger.warn("projects.registry.notice_failed", { error: errorMessage(error) });
    };
    try {
      const sent = send(this.deps.text);
      if (sent instanceof Promise) sent.catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}
