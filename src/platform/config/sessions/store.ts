import fs from "node:fs";
import { parseSessionStoreFile, type SessionEntry } from "../../../contracts/sessions/session-store-file.js";
import {
  parseConversationListFile,
  serializeConversationListFile,
  type ConversationItem,
} from "../../../contracts/sessions/conversation-list-file.js";
import { writeFileAtomic } from "../../fs/atomic.js";
import { quarantineFile } from "../../fs/json-file.js";
import { isNotFound } from "../../fs/errors.js";
import { errorMessage } from "../../../contracts/errors.js";
import { describeJsonSyntaxPosition, findJsonSyntaxPosition } from "../../../core/text/json-syntax-error.js";
import type { NewerFormat } from "../../../contracts/persisted-format.js";
import type { StructuredLogger } from "../../observability/structured-logger.js";

// Session metadata is reused across CLI reconnects, so its TTL is longer than the model profile cache (30s).
const CACHE_TTL_MS = 45_000;

/** The clock for the TTL check, `loadedAt` and the names of backup files. */
export type StoreClock = () => number;

/** How one kind of store file is read and written: its parser, its serializer and its warning names. */
export type JsonMapFormat<T> = {
  /**
   * `newer`: a newer build wrote the file (T-1542) — it is never written or moved; `entries` is what may still
   * be read of it (empty when nothing may).
   *
   * `kept`: given, when there are entries that do not fit, by a format that keeps them in the file (T-1627, the
   * conversation list) — those entries as they are on disk, by key. With it, no copy is made and `serialize` gets
   * them back to write. Without it (`sessions.json`), they are copied aside and the next write leaves them out.
   */
  readonly parse: (
    value: unknown,
  ) => {
    entries: Record<string, T>;
    rejectedKeys: readonly string[];
    kept?: Readonly<Record<string, unknown>>;
    newer?: NewerFormat;
  } | null;
  readonly serialize: (entries: Record<string, T>, kept: Readonly<Record<string, unknown>>) => unknown;
  /**
   * Warning names for a file moved aside as corrupt, for a file whose bad entries were left out, and for a file a
   * newer build wrote.
   */
  readonly events: { readonly corruptReset: string; readonly entriesRejected: string; readonly newerFormat: string };
};

type CacheEntry<T> = { data: Record<string, T>; loadedAt: number };

/**
 * A file problem a holder may want to pass on (T-1318). `corrupt`: the file was moved aside to `path`;
 * `unreadable`: `path` is the file itself, left where it is; `quarantine_failed` (T-1344): `path` is the file
 * itself — broken, but it could not be moved aside, so it stays and is not written over. `rejected` (T-1345):
 * `count` entries did not fit the schema and were left out — the file still answers with its good entries — and
 * the original was copied to `path`; told once, when that copy is made. For a format that keeps such entries in
 * the file (`kept`), `path` is the file itself and no copy is made; told once per object (one per Gateway start).
 */
export type MapFileProblem =
  | { readonly kind: "corrupt" | "unreadable" | "quarantine_failed"; readonly path: string }
  | { readonly kind: "rejected"; readonly path: string; readonly count: number };
export type MapFileProblemReport = (problem: MapFileProblem) => void;

/**
 * A write to a map file refused because the original could not be kept aside first (T-1344), so writing would
 * lose it. `quarantine_failed`: the file is broken and could not be moved aside (`read` throws this too).
 * `backup_failed`: some entries did not fit the schema and the copy of the original could not be made — reads
 * still answer with the good entries, but a write would drop the others with no copy left. `newer_format`: a
 * newer build wrote the file (T-1542); it stays read-only until that build is back.
 */
export class MapFileWriteRefusedError extends Error {
  readonly storePath: string;
  readonly reason: "quarantine_failed" | "backup_failed" | "newer_format";

  constructor(storePath: string, reason: "quarantine_failed" | "backup_failed" | "newer_format", detail: string) {
    super(`map file write refused (${reason}): ${storePath} — ${detail}`);
    this.name = "MapFileWriteRefusedError";
    this.storePath = storePath;
    this.reason = reason;
  }
}

/**
 * What a holder of store files uses — `JsonMapFiles` implements it over the disk. Tests that must not touch
 * the disk hand in an in-memory implementation of the same surface.
 */
export interface MapFiles<T> {
  /** `report` is per call, like `logger`: only the holder knows which project and which store the file is. */
  read(storePath: string, logger?: StructuredLogger, report?: MapFileProblemReport): Record<string, T>;
  update(
    storePath: string,
    updater: (store: Record<string, T>) => Promise<void> | void,
    logger?: StructuredLogger,
    report?: MapFileProblemReport,
  ): Promise<void>;
  exists(storePath: string): boolean;
  settle(storePath: string): Promise<void>;
  /** `settle` for every file this object has queued writes for — the Gateway shutdown drain waits here. */
  settleAll(): Promise<void>;
  forget(storePath: string): void;
}

/**
 * Reads and writes one kind of per-project map file, with the read cache and the per-file write queue they
 * share. `sessions.json` and `conversations.json` are two instances of this one mechanism, so both keep the
 * same ordering and backup rules.
 *
 * Assembly creates exactly one per file kind per process and hands it to every holder of those files.
 * That one object is what keeps writes to a file ordered: two queues for one file would let transcript and
 * store diverge. A second object over the same files would have its own cache, so it could answer with
 * stale content.
 */
export class JsonMapFiles<T> implements MapFiles<T> {
  private readonly cache = new Map<string, CacheEntry<T>>();
  /**
   * Per-file Promise chain. Concurrent `update` calls for one file are serialized without data loss, and
   * an error in one operation does not block the next.
   */
  private readonly queues = new Map<string, Promise<void>>();
  /** Files whose rejected entries were already backed up, so a read-only stretch does not copy them again. */
  private readonly reported = new Set<string>();
  /**
   * Files whose rejected entries could NOT be copied aside (T-1344). Reads go on with the good entries; writes
   * are refused until a later disk read makes the copy, since saving would drop the rejected entries uncopied.
   */
  private readonly unbacked = new Set<string>();
  /** Files a newer build wrote (T-1542): every write refused, never moved — until a read finds otherwise. */
  private readonly newer = new Set<string>();
  /**
   * Per file, the entries its format keeps in the file though they do not fit (`kept`, T-1627), as last read from
   * disk. Every write puts them back; a disk read replaces them, so a hand edit since is what is kept.
   */
  private readonly kept = new Map<string, Readonly<Record<string, unknown>>>();

  constructor(
    private readonly format: JsonMapFormat<T>,
    private readonly nowMs: StoreClock = () => Date.now(),
  ) {}

  /**
   * Read the store at `storePath`. Returns a deep clone so callers cannot mutate the cache.
   *
   * Only a missing file is a new store (`{}`). A file that cannot be read for any other reason throws:
   * answering `{}` would let the next write replace every session with one entry. A file whose content is
   * not a map is moved aside as `.corrupt-<ts>`; entries that do not fit the schema are left out and the
   * original is copied to `.corrupt-<ts>` first, so nothing is lost by the write that follows — unless the format
   * keeps them in the file (`kept`): then they are written back and no copy is made.
   *
   * The original is never written over without its copy (T-1344, the T-1229 rule of `platform/fs/json-file.ts`):
   * a broken file that cannot be moved aside — the move failed, or a copy of that name already exists — stays
   * where it is and this throws `MapFileWriteRefusedError`, like an unreadable file; it is not cached, so the next
   * read tries the move again. A copy of rejected entries that fails is retried by the next write, which is
   * refused until the copy is made (see `update`). An existing copy is never replaced.
   * `report` hears of a file moved aside (once — it is gone afterwards), of rejected entries when their copy is
   * made (once — see `reported`), of an unreadable file and of one that could not be moved aside (every time).
   * A file a newer build wrote reads as the entries its format still reads of it (`{}` for a higher version, the
   * known items for unknown top-level fields — T-1628) and is left where it is; `update` refuses it (T-1542).
   * It is not a problem to report — the Gateway's start scan tells the owner about it.
   */
  read(storePath: string, logger?: StructuredLogger, report?: MapFileProblemReport): Record<string, T> {
    const cached = this.cache.get(storePath);
    if (cached && this.nowMs() - cached.loadedAt < CACHE_TTL_MS) {
      return structuredClone(cached.data);
    }

    let content: string;
    try {
      content = fs.readFileSync(storePath, "utf-8");
    } catch (err) {
      if (isNotFound(err)) return {};
      report?.({ kind: "unreadable", path: storePath });
      throw err;
    }

    let json: { readonly value: unknown } | undefined;
    let parseError: string | undefined;
    try {
      json = { value: JSON.parse(content) };
    } catch {
      // Not JSON at all: handled below with the other corrupt content. The warning gets the position only — the
      // parser's message quotes the file.
      parseError = describeJsonSyntaxPosition(findJsonSyntaxPosition(content), "en");
    }
    // Outside the `try`: a format that throws is a bug, not a broken file, and must not move the file aside.
    const parsed = json === undefined ? null : this.format.parse(json.value);
    this.unbacked.delete(storePath);
    this.newer.delete(storePath);
    this.kept.delete(storePath);
    if (parsed?.newer !== undefined) {
      logger?.warn(this.format.events.newerFormat, { storePath, newer: parsed.newer.kind });
      this.newer.add(storePath);
      // What may still be read of it is the format's call (`{}` for a higher version); nothing is written, so
      // entries it left out need no copy.
      this.cache.set(storePath, { data: structuredClone(parsed.entries), loadedAt: this.nowMs() });
      return parsed.entries;
    }
    if (parsed === null) {
      // Silently resetting to {} would lose all session metadata, so the original is kept for recovery.
      const moved = this.backUp(storePath, "move", logger, this.format.events.corruptReset, {
        ...(parseError !== undefined ? { parseError } : {}),
      });
      if (!moved.ok) {
        // Answering {} here would let the next write replace the broken original, the one copy of its content.
        report?.({ kind: "quarantine_failed", path: storePath });
        throw new MapFileWriteRefusedError(storePath, "quarantine_failed", moved.error);
      }
      report?.({ kind: "corrupt", path: moved.backupPath });
      return {};
    }
    if (parsed.kept !== undefined) {
      // The entries stay in the file, so there is nothing to copy: they are written back with every write.
      this.kept.set(storePath, structuredClone(parsed.kept));
      if (!this.reported.has(storePath)) {
        // Once per object: the entries stay, so every later read would find them again.
        this.reported.add(storePath);
        logger?.warn(this.format.events.entriesRejected, { storePath, rejectedKeys: parsed.rejectedKeys });
        report?.({ kind: "rejected", path: storePath, count: parsed.rejectedKeys.length });
      }
    } else if (parsed.rejectedKeys.length > 0 && !this.reported.has(storePath)) {
      const copied = this.backUp(storePath, "copy", logger, this.format.events.entriesRejected, {
        rejectedKeys: parsed.rejectedKeys,
      });
      // Only a made copy counts as backed up; otherwise the next write retries it and is refused until it works.
      // The copy is made once per incident (`reported`), so that is when the holder hears of it — never before
      // the copy exists, since the notice points at it.
      if (copied.ok) {
        this.reported.add(storePath);
        report?.({ kind: "rejected", path: copied.backupPath, count: parsed.rejectedKeys.length });
      } else this.unbacked.add(storePath);
    }
    this.cache.set(storePath, { data: structuredClone(parsed.entries), loadedAt: this.nowMs() });
    return structuredClone(parsed.entries);
  }

  /**
   * Atomically update the store via a serialized Promise queue.
   *
   * - `updater` receives the current store and may mutate it directly.
   * - Calls for the same `storePath` run one at a time.
   * - A failing `updater` rejects the returned Promise but does NOT block later updates.
   * - A file whose original could not be kept aside is not written: the read throws (cannot be moved aside) or
   *   the write rejects with `MapFileWriteRefusedError` before `updater` runs (rejected entries not copied).
   */
  update(
    storePath: string,
    updater: (store: Record<string, T>) => Promise<void> | void,
    logger?: StructuredLogger,
    report?: MapFileProblemReport,
  ): Promise<void> {
    const prev = this.queues.get(storePath) ?? Promise.resolve();

    let resolveResult!: () => void;
    let rejectResult!: (err: unknown) => void;
    const result = new Promise<void>((res, rej) => {
      resolveResult = res;
      rejectResult = rej;
    });

    // Queue entry that ALWAYS resolves so the chain is never poisoned.
    const queueEntry = prev.then(async () => {
      try {
        // A missing copy is retried by a disk read, so the cached content must not answer for it.
        if (this.unbacked.has(storePath)) this.cache.delete(storePath);
        const store = this.read(storePath, logger, report);
        if (this.newer.has(storePath)) {
          throw new MapFileWriteRefusedError(storePath, "newer_format", "a newer build wrote this file");
        }
        if (this.unbacked.has(storePath)) {
          throw new MapFileWriteRefusedError(storePath, "backup_failed", "the copy of the rejected entries could not be made");
        }
        await updater(store);
        this.save(storePath, store);
        resolveResult();
      } catch (err) {
        rejectResult(err);
        // Intentionally NOT rethrowing — the queue must continue.
      }
    });

    this.queues.set(storePath, queueEntry);
    return result;
  }

  /** Whether the file exists (or this object already holds it) — a missing file reads as an empty map. */
  exists(storePath: string): boolean {
    return this.cache.has(storePath) || fs.existsSync(storePath);
  }

  /**
   * Resolves once every write queued for `storePath` has reached the disk, including writes queued
   * while waiting. Never rejects: a failed write already rejected its own caller, and this is only
   * an ordering point (project deletion waits here before it moves the folder, because a write that
   * lands afterwards would recreate the folder at the old path).
   */
  async settle(storePath: string): Promise<void> {
    for (;;) {
      const pending = this.queues.get(storePath);
      if (!pending) return;
      await pending;
      if (this.queues.get(storePath) === pending) return;
    }
  }

  /**
   * Resolves once the queued writes of **every** file have reached the disk, including writes queued while
   * waiting (on any file). Never rejects, like `settle`. The queue map is the one record of which files still
   * have writes pending, so the shutdown drain waits here instead of rebuilding a file list from the projects.
   */
  async settleAll(): Promise<void> {
    for (;;) {
      const pending = [...this.queues.values()];
      await Promise.all(pending);
      const now = [...this.queues.values()];
      if (now.length === pending.length && now.every((queue, index) => queue === pending[index])) return;
    }
  }

  /**
   * Drops what this object remembers about `storePath`. For a store file that has been moved away
   * (project deletion): the read cache would otherwise keep answering with the old content for its
   * TTL, so a project created again under the same name would be handed the old session list.
   */
  forget(storePath: string): void {
    this.cache.delete(storePath);
    this.queues.delete(storePath);
    this.reported.delete(storePath);
    this.unbacked.delete(storePath);
    this.newer.delete(storePath);
    this.kept.delete(storePath);
  }

  private save(storePath: string, data: Record<string, T>): void {
    // Atomic write (tmp + rename). A crash mid-write would truncate the JSON and corrupt all session
    // metadata (shared utility in platform/fs/atomic.ts).
    writeFileAtomic(storePath, JSON.stringify(this.format.serialize(data, this.kept.get(storePath) ?? {}), null, 2));
    this.cache.set(storePath, { data: structuredClone(data), loadedAt: this.nowMs() });
  }

  /**
   * Keep the original file as `.corrupt-<ts>` before it is replaced. The move is `quarantineFile`'s; the copy
   * likewise never replaces an existing file of that name (T-1344). A failure is recorded in the warning and
   * returned — the caller refuses the write it would have allowed. The backup file is itself a durable signal
   * of the incident.
   */
  private backUp(
    storePath: string,
    how: "move" | "copy",
    logger: StructuredLogger | undefined,
    event: string,
    extra: Record<string, unknown> = {},
  ): { readonly ok: true; readonly backupPath: string } | { readonly ok: false; readonly error: string } {
    const now = this.nowMs();
    const result = how === "move" ? quarantineFile(storePath, now) : copyAside(storePath, now);
    logger?.warn(event, {
      storePath,
      backupPath: result.backupPath,
      ...(result.error !== undefined ? { backupError: result.error } : {}),
      ...extra,
    });
    if (result.backupPath !== undefined) return { ok: true, backupPath: result.backupPath };
    return { ok: false, error: result.error ?? "backup failed" };
  }
}

/** Copies `file` to `<file>.corrupt-<nowMs>`, refusing (never replacing) an existing copy of that name. Never throws. */
function copyAside(file: string, nowMs: number): { backupPath?: string; error?: string } {
  const backupPath = `${file}.corrupt-${nowMs}`;
  try {
    fs.copyFileSync(file, backupPath, fs.constants.COPYFILE_EXCL);
    return { backupPath };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

const SESSION_STORE_FORMAT: JsonMapFormat<SessionEntry> = {
  parse: parseSessionStoreFile,
  serialize: (entries) => entries,
  events: {
    corruptReset: "session-store.corrupt-reset",
    entriesRejected: "session-store.entries-rejected",
    newerFormat: "session-store.newer-format",
  },
};

const CONVERSATION_LIST_FORMAT: JsonMapFormat<ConversationItem> = {
  parse: parseConversationListFile,
  serialize: serializeConversationListFile,
  events: {
    corruptReset: "conversation-list.corrupt-reset",
    entriesRejected: "conversation-list.entries-rejected",
    newerFormat: "conversation-list.newer-format",
  },
};

/**
 * The seats of each project (`sessions.json`).
 *
 * An entry that does not fit the schema is not kept in the file the way `conversations.json` keeps one (`kept`,
 * T-1627): the original is copied aside and the next write leaves the entry out. That is on purpose. A seat only
 * points at the conversation a channel shows, so it holds nothing of the user's and is made again when the seat
 * is next used; the conversation records (`conversations.json`) and the transcripts stay. The new seat may show
 * a different conversation: an owner seat that is not pinned attaches, on entering, to the owner's most recent
 * open conversation with turns (`decideEnter`); otherwise a new one is started.
 */
export class SessionStoreFiles extends JsonMapFiles<SessionEntry> {
  constructor(nowMs?: StoreClock) {
    super(SESSION_STORE_FORMAT, nowMs);
  }
}

/** The conversations of each project (`conversations.json`). */
export class ConversationListFiles extends JsonMapFiles<ConversationItem> {
  constructor(nowMs?: StoreClock) {
    super(CONVERSATION_LIST_FORMAT, nowMs);
  }
}
