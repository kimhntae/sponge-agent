/**
 * platform/projects/missed-inbox.ts
 *
 * Per-project inbox for missed notifications (project inbox), where cron results and security warnings pile
 * up when no CLI window is there to receive them. There is one file per project, kept in the state folder
 * **outside** the project folder (home). It is sponge's state, so it is not placed where the agent could read
 * it (spec WM-02). `core/config/data-layout.ts` decides the location.
 *
 * Each project keeps only the latest `MISSED_INBOX_MAX_ITEMS` items; the count of pushed-out items
 * accumulates in `dropped`. Nothing is written when the project directory is missing (deleted or
 * unregistered), so a deleted project is not revived.
 *
 * It is the last place these notifications exist, so nothing here loses them silently (T-1229):
 * - **Delivery is two steps.** `take` moves the inbox to its taken file and hands the items over; the
 *   caller confirms delivery with `confirmTaken` (the file goes) or gives them back with `putBack`. If the
 *   process dies in between, `recoverTaken` at startup puts the taken items back in front of the inbox.
 *   An unconfirmed earlier take found by `take` is handed over again, ahead of the new items — showing a
 *   notification twice beats losing it.
 * - **A broken inbox is never written over** (`platform/fs/json-file.ts` write policy): it reads as empty
 *   and is moved aside to `<file>.corrupt-<ms>` before the next write; an unreadable one is not written.
 * - **Damage reaches the owner the same way the notifications do** (T-1317). Wherever a broken inbox or taken
 *   file is moved aside (`take`, reading the taken file, the write gate under `append`/`putBack`/`recoverTaken`),
 *   a `corrupt` finding goes into the batch being handed over or written, so it is stored with the items and
 *   follows the same take → confirm/put back steps: shown once, kept until then. An unreadable file cannot be
 *   written, and it is still unreadable at the next start, so its finding is not stored: this instance (one per
 *   gateway start) adds it to a take until a delivery carrying it is confirmed.
 * - **A file a newer build wrote is left alone** (T-1542): the inbox or taken file is neither moved, taken nor
 *   written, and a take hands over nothing while either is newer — its items wait for the newer build. It is not
 *   a damage finding; the Gateway's start scan tells the owner about it.
 * - **An item's kept files travel with it** (T-1914): every step moves whole items, so the paths a held result's
 *   files were kept under stay on their own item through take, put back, recovery and the cap.
 */
import fs from "node:fs";
import { MISSED_INBOX_MAX_ITEMS, type MissedDamage } from "../../contracts/gateway/missed-notifications.js";
import { missedNotificationsFormat, type InboxBatch, type InboxItem } from "../../contracts/projects/missed-inbox-file.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, quarantineFile, readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { WriteFailureCount } from "../observability/write-failure-count.js";
import { errorMessage } from "../../contracts/errors.js";

/** What the taken file holds: a batch, nothing, or a file a newer build wrote (left alone). */
type TakenRead = InboxBatch | undefined | "newer";
const EMPTY: InboxBatch = { items: [], dropped: 0 };

export type MissedInboxOptions = {
  /**
   * projectId → project folder (home). It is the criterion for **whether the project exists**,
   * not the location of the inbox file.
   */
  projectDir: (projectId: string) => string;
  /** projectId → inbox file (`ProjectStore.missedInboxFile`). */
  inboxFile: (projectId: string) => string;
  /** projectId → the inbox while it is being delivered (`ProjectStore.missedInboxTakenFile`). */
  takenFile: (projectId: string) => string;
  logger: StructuredLogger;
  /** Clock for the names of quarantined copies and the time of findings. Defaults to the system clock. */
  now?: () => number;
  /** Where writes that never reached the disk (refused or thrown) are counted; the Gateway hands the one its status board reads. Absent: its own. */
  writeFailures?: WriteFailureCount;
};

/** Findings of `a` then `b`; an `unreadable` finding is the same news however often it was seen, so it is kept once. */
function mergeDamage(a: readonly MissedDamage[], b: readonly MissedDamage[]): MissedDamage[] {
  const out: MissedDamage[] = [];
  for (const finding of [...a, ...b]) {
    if (finding.kind === "unreadable" && out.some((d) => d.kind === "unreadable")) continue;
    out.push(finding);
  }
  return out;
}

/** `a` then `b`, with the item cap applied (oldest pushed out and counted). Findings are never capped. */
function merge(a: InboxBatch, b: InboxBatch): InboxBatch {
  const items = [...a.items, ...b.items];
  const overflow = Math.max(0, items.length - MISSED_INBOX_MAX_ITEMS);
  const damage = mergeDamage(a.damage ?? [], b.damage ?? []);
  return {
    items: items.slice(overflow),
    dropped: a.dropped + b.dropped + overflow,
    // Left out when empty, so a batch without findings keeps the shape older files and readers know.
    ...(damage.length > 0 ? { damage } : {}),
  };
}

function isEmpty(value: InboxBatch): boolean {
  return value.items.length === 0 && value.dropped === 0 && (value.damage ?? []).length === 0;
}

function hasUnreadable(value: InboxBatch): boolean {
  return (value.damage ?? []).some((d) => d.kind === "unreadable");
}

function damageOnly(finding: MissedDamage | undefined): InboxBatch {
  return finding ? { items: [], dropped: 0, damage: [finding] } : EMPTY;
}

/**
 * How many notifications a moved-aside copy held, when it is still JSON with an `items` array (a file that
 * failed the schema, not the JSON parse). `undefined` when that cannot be told — the owner then reads "some".
 */
function countLost(backupPath: string): number | undefined {
  const read = readJsonFile(backupPath, {
    parse: (raw) => ({
      ok: true as const,
      value:
        typeof raw === "object" && raw !== null && "items" in raw && Array.isArray(raw.items) ? raw.items.length : undefined,
    }),
  });
  return read.kind === "ok" ? read.value : undefined;
}

export class MissedInbox {
  /** Projects whose unreadable finding was delivered during this start — not repeated until the next one. */
  private readonly unreadableShown = new Set<string>();
  /** Projects whose last take carried an unreadable finding not yet confirmed. */
  private readonly unreadablePending = new Set<string>();
  /** Projects whose taken file could not be read since the last take (`readTaken` from `recoverTaken`). */
  private readonly takenUnreadable = new Set<string>();

  private readonly writeFailures: WriteFailureCount | undefined;

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }

  constructor(private readonly options: MissedInboxOptions) {
    this.writeFailures = options.writeFailures;
  }

  /** Writes that never reached the disk (refused or thrown) since this store was made; the status board reads it. */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  /** Appends one notification. Returns false when it cannot be written; the caller logs the loss. */
  append(projectId: string, item: InboxItem): boolean {
    return this.update(projectId, (current) => merge(current, { items: [item], dropped: 0 }));
  }

  /**
   * Hands over the accumulated notifications and findings; they stay in the taken file until `confirmTaken`
   * or `putBack`. Returns `undefined`, touching nothing, when there is nothing to hand over.
   */
  take(projectId: string): InboxBatch | undefined {
    const file = this.options.inboxFile(projectId);
    const takenFile = this.options.takenFile(projectId);
    const stale = this.readTaken(projectId);
    const read = readJsonFile(file, missedNotificationsFormat);
    if (stale === "newer" || read.kind === "newer") {
      // Taking would rename or rewrite a file this build does not fully understand.
      if (read.kind === "newer") this.warn(projectId, "newer_format", read.reason);
      return undefined;
    }
    let fresh: InboxBatch = EMPTY;
    if (read.kind === "ok") fresh = read.value;
    if (read.kind === "corrupt") fresh = damageOnly(this.quarantine(projectId, file, read.reason));
    if (read.kind === "unreadable") this.warn(projectId, "unreadable", read.reason);
    let handed = merge(stale ?? EMPTY, fresh);
    const unreadableNow = read.kind === "unreadable" || this.takenUnreadable.delete(projectId);
    if (unreadableNow && !this.unreadableShown.has(projectId)) {
      handed = merge(handed, damageOnly({ kind: "unreadable", ts: this.nowMs() }));
    }
    if (hasUnreadable(handed)) this.unreadablePending.add(projectId);
    else this.unreadablePending.delete(projectId);
    if (isEmpty(handed)) {
      if (read.kind === "ok") fs.rmSync(file, { force: true });
      if (stale) fs.rmSync(takenFile, { force: true });
      return undefined;
    }
    if (read.kind === "ok" && !stale) {
      // The common case: the inbox itself becomes the taken file, so a crash leaves it on disk.
      fs.renameSync(file, takenFile);
    } else if (handed.items.length === 0 && handed.dropped === 0) {
      // Only findings to hand over: they must not make a take throw where it used to hand over nothing. If the
      // taken copy cannot be written they are shown unsaved — the moved-aside copy itself stays on disk.
      try {
        writeFileAtomic(takenFile, JSON.stringify(handed));
      } catch (error) {
        this.options.logger.warn("missed_inbox.damage_unsaved", { projectId, reason: errorMessage(error) });
      }
      if (read.kind === "ok") fs.rmSync(file, { force: true });
    } else {
      writeFileAtomic(takenFile, JSON.stringify(handed));
      if (read.kind === "ok") fs.rmSync(file, { force: true });
    }
    return handed;
  }

  /** Delivery of the last `take` went through: the taken items, and the findings with them, are gone for good. */
  confirmTaken(projectId: string): void {
    fs.rmSync(this.options.takenFile(projectId), { force: true });
    if (this.unreadablePending.delete(projectId)) this.unreadableShown.add(projectId);
  }

  /**
   * Puts back what `take` returned, or the part of it that was not shown (T-2014), when it could not be delivered, **in front of** anything that arrived
   * since. `dropped` adds up, and the item cap applies as in `append` (oldest pushed out and counted).
   * Returns false, writing nothing, when the project directory is missing or the inbox cannot be
   * written; the taken file then stays for `recoverTaken`.
   */
  putBack(projectId: string, missed: InboxBatch): boolean {
    // Not shown: an unreadable finding it carried is due again at the next take, which adds it while the file
    // still cannot be read — it is not stored (see the header). One missing from what comes back was shown.
    if (this.unreadablePending.delete(projectId) && !hasUnreadable(missed)) this.unreadableShown.add(projectId);
    const done = this.update(projectId, (current) => merge(withoutUnreadable(missed), current));
    if (done) fs.rmSync(this.options.takenFile(projectId), { force: true });
    return done;
  }

  /**
   * At startup: a taken file left by a delivery that never finished goes back in front of the inbox.
   * Returns whether anything was put back. Never throws.
   */
  recoverTaken(projectId: string): boolean {
    try {
      const taken = this.readTaken(projectId);
      if (taken === undefined || taken === "newer") return false;
      const done = this.update(projectId, (current) => merge(withoutUnreadable(taken), current));
      if (done) fs.rmSync(this.options.takenFile(projectId), { force: true });
      return done && !isEmpty(taken);
    } catch (error) {
      // Startup goes on; the taken file stays and is tried again at the next start.
      this.options.logger.warn("missed_inbox.recover_failed", { projectId, reason: errorMessage(error) });
      return false;
    }
  }

  /**
   * The taken file's batch, or `undefined` when there is none. A broken one is moved aside and comes back as
   * a batch holding only its `corrupt` finding, so the caller carries the news on; an unreadable one is
   * remembered for the next `take` to report; a newer one is left alone (`"newer"`).
   */
  private readTaken(projectId: string): TakenRead {
    const takenFile = this.options.takenFile(projectId);
    const read = readJsonFile(takenFile, missedNotificationsFormat);
    if (read.kind === "ok") return read.value;
    if (read.kind === "newer") {
      this.warn(projectId, "newer_format", read.reason);
      return "newer";
    }
    if (read.kind === "corrupt") {
      const finding = this.quarantine(projectId, takenFile, read.reason);
      return finding ? damageOnly(finding) : undefined;
    }
    if (read.kind === "unreadable") {
      this.warn(projectId, "unreadable", read.reason);
      this.takenUnreadable.add(projectId);
    }
    return undefined;
  }

  /** Read, change, write under the shared write policy. False when the project is gone or the write is refused. */
  private update(projectId: string, change: (current: InboxBatch) => InboxBatch): boolean {
    if (!fs.existsSync(this.options.projectDir(projectId))) return false;
    const file = this.options.inboxFile(projectId);
    const gate = prepareJsonWrite(file, missedNotificationsFormat, this.nowMs());
    if (gate.kind === "refuse") {
      this.recordWriteFailure();
      this.options.logger.warn("missed_inbox.write_refused", { projectId, reason: gate.reason });
      return false;
    }
    let current = gate.current ?? EMPTY;
    if (gate.backupPath !== undefined) {
      this.options.logger.warn("missed_inbox.corrupt", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
      // What was moved aside is gone from the inbox: its finding takes its place, ahead of what is written now.
      current = damageOnly(this.corruptFinding(gate.backupPath));
    }
    try {
      writeFileAtomic(file, JSON.stringify(change(current)));
      return true;
    } catch (error) {
      this.recordWriteFailure();
      this.options.logger.warn("missed_inbox.write_failed", { projectId, reason: errorMessage(error) });
      return false;
    }
  }

  /**
   * Moves a broken file aside and returns the finding to carry, or `undefined` when the move failed — the file
   * then stays where it is, nothing is lost yet, and the next read tries again.
   */
  private quarantine(projectId: string, file: string, reason: string): MissedDamage | undefined {
    const moved = quarantineFile(file, this.nowMs());
    this.options.logger.warn("missed_inbox.corrupt", {
      projectId,
      reason,
      ...(moved.backupPath !== undefined ? { backupPath: moved.backupPath } : { backupError: moved.error }),
    });
    return moved.backupPath !== undefined ? this.corruptFinding(moved.backupPath) : undefined;
  }

  private corruptFinding(backupPath: string): MissedDamage {
    const lost = countLost(backupPath);
    return { kind: "corrupt", ts: this.nowMs(), backupPath, ...(lost !== undefined ? { lost } : {}) };
  }

  private warn(projectId: string, kind: "unreadable" | "newer_format", reason: string): void {
    this.options.logger.warn("missed_inbox.unreadable", { projectId, kind, reason });
  }

  private nowMs(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** A batch going back to the file without its unreadable finding — that one is never stored. */
function withoutUnreadable(value: InboxBatch): InboxBatch {
  return merge(EMPTY, { ...value, damage: (value.damage ?? []).filter((d) => d.kind !== "unreadable") });
}
