/**
 * app/cron/scheduled-result-files.ts
 *
 * The files a scheduled run attached with `send_file`, kept per run until its result is delivered (T-1863).
 *
 * The tool attaches; the cron result delivery (`run-delivery.ts`) takes the run's files when the run ends and sends
 * them to the conversation the result landed in. It is its own object, built once by the gateway assembly and handed
 * to both (principle 7), because the tools are assembled before the delivery is wired. In memory only: a file
 * attached by a run that never ends with an event is dropped with the process.
 */
import type { OutgoingFile, ScheduledResultFiles } from "../../contracts/channels/file-send.js";

export class ScheduledResultFileShelf implements ScheduledResultFiles {
  private readonly byRun = new Map<string, OutgoingFile[]>();

  attach(runId: string, file: OutgoingFile): void {
    const files = this.byRun.get(runId) ?? [];
    files.push(file);
    this.byRun.set(runId, files);
  }

  /** A run's files in the order attached, removed from the shelf. */
  take(runId: string): readonly OutgoingFile[] {
    const files = this.byRun.get(runId) ?? [];
    this.byRun.delete(runId);
    return files;
  }

  clear(): void {
    this.byRun.clear();
  }
}
