import { mkdir, appendFile, readFile } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { TranscriptEntryShape as TranscriptEntry } from "../../contracts/runtime.js";
import type { CredentialScanner } from "../../contracts/security/monitor.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { getDefaultDataDir } from "../config/default-paths.js";
import { transcriptFilePath } from "../config/sessions/transcript-paths.js";
import { backupPathsOldestFirst, rotateFileKeepingAll } from "../fs/rotate-file.js";
import { hasCompactionSeed } from "../../core/compaction/compaction-seed.js";
import { isNotFound } from "../fs/errors.js";
import {
  IGNORE_LINE,
  jsonLineFormat,
  parseJsonLines,
  type JsonLineFormat,
  type JsonLineParser,
  type JsonLinesRead,
} from "../fs/json-lines.js";
import { errorMessage } from "../../contracts/errors.js";
import type { SentPrompt } from "../../contracts/execution.js";
import { parseTranscriptEntry, TRANSCRIPT_LINE_VERSION } from "../../contracts/sessions/transcript-entry.js";
import type { WriteFailureCount } from "../observability/write-failure-count.js";

/**
 * One `debug_prompt` line: what the provider actually sent on one attempt (`SentPrompt`). It replaced the
 * earlier `message`·`transcript` pair, which was taken before the context was assembled and so never held
 * the system prompt or project context. Old lines may still sit in a file; `load` skips both shapes.
 */
export type DebugPromptPayload = {
  runId: string;
  attempt: number;
  model: string;
  provider: string;
  sent: SentPrompt;
  at: string;
};

/**
 * Appends conversation records to `sessions/<sessionId>.jsonl` in each project's state folder.
 * The **session key** decides which project that is. The session ID alone cannot tell
 * (`/clear` changes it); the location rule lives in `core/config/data-layout.ts`.
 * Never throws — write failures are logged and swallowed (fail-open, per
 * 00_requirements.md NFR: persistence must not block a run).
 *
 * A line for a project that is not live (`liveProject` answers false — a deleted project) is not written:
 * the write would create the state folder again at the old name, and that leftover folder blocks creating
 * a project under the name. Refusing here, where every line passes, covers every caller — a new RPC that
 * writes under a session key is covered without being listed anywhere.
 */
export interface TranscriptWriter {
  append(sessionKey: string, sessionId: string, entry: TranscriptEntry): void;
  appendDebugPrompt(sessionKey: string, sessionId: string, payload: DebugPromptPayload): void;
  /**
   * Resolve the jsonl path a given session's entries are (or would be) written to.
   * Callers that need the path outside this writer (e.g. compaction) MUST go through
   * this method rather than recomputing it — otherwise a different data directory
   * default would silently point compaction at a different file than the writer uses.
   */
  resolvePath(sessionKey: string, sessionId: string): string;
  /**
   * Reads back the conversation records of one session from its current jsonl, reaching back through
   * rotated backups when the last compaction seed lies in one (with no seed anywhere, the current file
   * alone). The caller slices from that seed. Synchronous on purpose: the runtime's transcript accessor is synchronous, and having no
   * await between the check and the fill is what keeps two loads of one session from interleaving.
   * Never throws — a missing file is an empty conversation, unreadable lines are skipped with a warn.
   * `newerLines` counts the lines a newer build wrote that this read left out (T-1737): they are in neither the
   * screen nor the model's record, so the owner is told when the conversation is opened (T-1752).
   */
  load(sessionKey: string, sessionId: string): TranscriptLoad;
  /**
   * Every conversation record of one session, rotated backups included, oldest first — the whole record
   * the `tool_output` tool resolves references against (compaction never deletes lines, so this is the
   * original of every line). Asynchronous: the files may be tens of megabytes and nothing waits on a
   * synchronous answer. Never throws, like `load`.
   */
  loadAll(sessionKey: string, sessionId: string): Promise<TranscriptEntry[]>;
}

export type TranscriptWhole = { readonly entries: TranscriptEntry[]; readonly complete: boolean };

/** What `TranscriptWriter.load` read back: the records kept, and how many lines a newer build wrote were left out. */
export type TranscriptLoad = { entries: TranscriptEntry[]; newerLines: number };

export class NoopTranscriptWriter implements TranscriptWriter {
  append(): void {}
  appendDebugPrompt(): void {}
  load(): TranscriptLoad {
    return { entries: [], newerLines: 0 };
  }
  async loadAll(): Promise<TranscriptEntry[]> {
    return [];
  }
  resolvePath(sessionKey: string, sessionId: string): string {
    return transcriptPath(dataLayout(getDefaultDataDir()), sessionKey, sessionId);
  }
}

function transcriptPath(layout: DataLayout, sessionKey: string, sessionId: string): string {
  const project = layout.projectState(projectIdOfSessionKey(sessionKey));
  return transcriptFilePath(sessionId, project.transcriptsDir);
}

function isDebugLine(value: unknown): boolean {
  return typeof value === "object" && value !== null && "type" in value;
}

/** Debug prompt lines share the file but are not conversation records, so they are passed over uncounted. */
function parseTranscriptLine(value: unknown): ReturnType<JsonLineParser<TranscriptEntry>> {
  return isDebugLine(value) ? IGNORE_LINE : parseTranscriptEntry(value);
}

/** Steps get the debug prompt lines too (`contracts/persisted-format.ts` "Line files"). */
export const TRANSCRIPT_LINES: JsonLineFormat<TranscriptEntry> = jsonLineFormat({
  version: TRANSCRIPT_LINE_VERSION,
  steps: {},
  parse: parseTranscriptLine,
});

/** Same value as the gateway log (FileLogSink); there is no reason to differ, so it is reused. */
const DEFAULT_TRANSCRIPT_MAX_BYTES = 10 * 1024 * 1024;

export type JsonlTranscriptWriterOptions = {
  /** sponge data folder. Omitted means the default (`~/.sponge` or `SPONGE_DATA_DIR`). */
  dataDir?: string;
  logger: StructuredLogger;
  credentialScanner?: CredentialScanner;
  debugEnabled: boolean;
  /**
   * Transcript file size limit in bytes. When exceeded, the file rotates to `.1` and older backups move up one
   * number. Default 10MB. There is no backup count: the transcript is the user's conversation, so no backup is
   * ever deleted and disk use has no upper bound (T-1541).
   */
  maxBytes?: number;
  /** Whether a project may get files written (`app/projects/project-liveness.ts`). Omitted: every project may. */
  liveProject?: (projectId: string) => boolean;
  /** How lines are read back. Omitted: `TRANSCRIPT_LINES`; a test passes a format of a higher version. */
  lineFormat?: JsonLineFormat<TranscriptEntry>;
  /** Where lost lines are counted; the Gateway hands the one its status board reads. Absent: its own. */
  writeFailures?: WriteFailureCount;
  /**
   * Told of every conversation line the moment it is queued, so a reader that keeps its own view of a conversation
   * (`app/security/web-address-gate.ts`) misses none. Every line passes this writer — a run's, an injected one, and
   * the ones that arrive from outside a run — which no hook point does. Not told of debug prompt lines.
   */
  onAppend?: (sessionKey: string, sessionId: string, entry: TranscriptEntry) => void;
};

export class JsonlTranscriptWriter implements TranscriptWriter {
  private readonly layout: DataLayout;
  private readonly logger: StructuredLogger;
  private readonly credentialScanner: CredentialScanner | undefined;
  private readonly debugEnabled: boolean;
  private readonly maxBytes: number;
  private readonly liveProject: (projectId: string) => boolean;
  private readonly lineFormat: JsonLineFormat<TranscriptEntry>;
  private readonly chains = new Map<string, Promise<void>>();
  /**
   * Maps file path to current size in bytes. Tracked by **file path** alongside the write chain,
   * because session IDs can overlap across projects.
   */
  private readonly sizes = new Map<string, number>();
  /**
   * Lines dropped because they could not be written (T-1544). A failed write is swallowed so persistence never
   * blocks a run, which leaves only a warn line; the Gateway puts this count in the `status` RPC so the owner can
   * see that records are being lost, like the log file's `FileLogSink` count. A refused line for a deleted project
   * and a failed rotation (the line is still written) are not counted: nothing the user wanted kept is lost.
   */
  private readonly writeFailures: WriteFailureCount | undefined;
  private readonly onAppend: JsonlTranscriptWriterOptions["onAppend"];

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }

  constructor(options: JsonlTranscriptWriterOptions) {
    this.layout = dataLayout(options.dataDir ?? getDefaultDataDir());
    this.logger = options.logger;
    this.credentialScanner = options.credentialScanner;
    this.debugEnabled = options.debugEnabled;
    this.maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_MAX_BYTES;
    this.liveProject = options.liveProject ?? (() => true);
    this.lineFormat = options.lineFormat ?? TRANSCRIPT_LINES;
    this.writeFailures = options.writeFailures;
    this.onAppend = options.onAppend;
  }

  resolvePath(sessionKey: string, sessionId: string): string {
    return transcriptPath(this.layout, sessionKey, sessionId);
  }

  append(sessionKey: string, sessionId: string, entry: TranscriptEntry): void {
    this.onAppend?.(sessionKey, sessionId, entry);
    this.enqueue(sessionKey, sessionId, entry);
  }

  load(sessionKey: string, sessionId: string): TranscriptLoad {
    const mainPath = this.mainPathOrWarn(sessionKey, sessionId);
    if (mainPath === undefined) return { entries: [], newerLines: 0 };
    const main = this.readSyncOrWarn(sessionId, mainPath);
    // Fail-open like the write side: an unreadable file must not block the run (the read logged it).
    if (main === undefined) return { entries: [], newerLines: 0 };
    let loaded = parseJsonLines(main, this.lineFormat);
    if (!hasCompactionSeed(loaded.values)) loaded = this.reachBackToSeed(sessionId, mainPath, loaded);
    this.reportLeftOut(sessionId, loaded);
    return { entries: loaded.values, newerLines: loaded.newer };
  }

  /**
   * The current file's records with older backups put in front, newest backup first, until the joined list
   * holds the last compaction seed — the restart reads the conversation back to where compaction restarted it,
   * also when that seed was rotated out (T-1541). Joining before each check finds a seed pair split across a
   * rotation. With no seed anywhere, or a backup that cannot be read on the way, the current file alone is kept,
   * as before rotation kept backups: what a seedless conversation loads is not this change's to decide.
   */
  private reachBackToSeed(
    sessionId: string,
    mainPath: string,
    main: JsonLinesRead<TranscriptEntry>,
  ): JsonLinesRead<TranscriptEntry> {
    let values = main.values;
    let skipped = main.skipped;
    let newer = main.newer;
    let older = main.older;
    for (const backup of this.backupsOldestFirstOrWarn(sessionId, mainPath).reverse()) {
      const content = this.readSyncOrWarn(sessionId, backup);
      if (content === undefined) return main;
      const part = parseJsonLines(content, this.lineFormat);
      values = [...part.values, ...values];
      skipped += part.skipped;
      newer += part.newer;
      older += part.older;
      if (hasCompactionSeed(values)) return { values, skipped, newer, older };
    }
    return main;
  }

  /** A file's text; a missing file is empty, an unreadable one is logged and `undefined`. */
  private readSyncOrWarn(sessionId: string, filePath: string): string | undefined {
    try {
      return readFileSync(filePath, "utf8");
    } catch (error) {
      if (isNotFound(error)) return "";
      this.logger.warn("transcript.load.failed", { sessionId, error: errorMessage(error) });
      return undefined;
    }
  }

  async loadAll(sessionKey: string, sessionId: string): Promise<TranscriptEntry[]> {
    return (await this.loadWhole(sessionKey, sessionId)).entries;
  }

  /**
   * `loadAll`, and whether the record was read whole: `complete` is false when a file could not be read or a line was
   * left out (broken, or of another version). For a caller that must not take a gap for "it was never there" (PM-33).
   */
  async loadWhole(sessionKey: string, sessionId: string): Promise<TranscriptWhole> {
    const mainPath = this.mainPathOrWarn(sessionKey, sessionId);
    if (mainPath === undefined) return { entries: [], complete: false };
    // Lines queued for this file are written first: a cut tool result hands its reference to the model the moment
    // the line is queued (T-1933), and the model may read that reference back before the append lands.
    await this.chains.get(mainPath);
    const parts: string[] = [];
    const backups = this.listBackupsOrWarn(sessionId, mainPath);
    let complete = backups !== undefined;
    for (const filePath of [...(backups ?? []), mainPath]) {
      try {
        parts.push(await readFile(filePath, "utf8"));
      } catch (error) {
        if (isNotFound(error)) continue;
        // Fail-open like `load`: a file that cannot be read leaves out its lines, and says so.
        complete = false;
        this.logger.warn("transcript.load.failed", { sessionId, error: errorMessage(error) });
      }
    }
    // Torn lines and lines of another shape are skipped and reported once.
    const read = parseJsonLines(parts.join("\n"), this.lineFormat);
    this.reportLeftOut(sessionId, read);
    return { entries: read.values, complete: complete && read.skipped === 0 && read.newer === 0 && read.older === 0 };
  }

  private mainPathOrWarn(sessionKey: string, sessionId: string): string | undefined {
    try {
      return this.resolvePath(sessionKey, sessionId);
    } catch (error) {
      this.logger.warn("transcript.load.failed", { sessionId, error: errorMessage(error) });
      return undefined;
    }
  }

  /** Every rotated backup of a transcript, oldest first (`backupPathsOldestFirst`); a folder that cannot be listed is logged. */
  private backupsOldestFirstOrWarn(sessionId: string, mainPath: string): string[] {
    return this.listBackupsOrWarn(sessionId, mainPath) ?? [];
  }

  private listBackupsOrWarn(sessionId: string, mainPath: string): string[] | undefined {
    try {
      return backupPathsOldestFirst(mainPath);
    } catch (error) {
      this.logger.warn("transcript.load.failed", { sessionId, error: errorMessage(error) });
      return undefined;
    }
  }

  /**
   * One warning per read for each kind of line left out: broken, written by a newer build (T-1737), and older but not
   * moved forward (T-1755). Told apart, since only the first is damage; the other two stay in the file as they are.
   */
  private reportLeftOut(sessionId: string, read: JsonLinesRead<TranscriptEntry>): void {
    if (read.skipped > 0) this.logger.warn("transcript.load.bad_lines", { sessionId, skipped: read.skipped });
    if (read.newer > 0) this.logger.warn("transcript.load.newer_lines", { sessionId, count: read.newer });
    if (read.older > 0) this.logger.warn("transcript.load.older_lines", { sessionId, count: read.older });
  }

  appendDebugPrompt(sessionKey: string, sessionId: string, payload: DebugPromptPayload): void {
    if (!this.debugEnabled) return;

    if (this.credentialScanner) {
      try {
        this.credentialScanner.scan(JSON.stringify(payload));
      } catch (error) {
        this.logger.warn("transcript.debug.credential_detected", {
          sessionId,
          error: errorMessage(error),
        });
        return;
      }
    }

    this.enqueue(sessionKey, sessionId, { type: "debug_prompt", ...payload });
  }

  /**
   * Resolves once every line queued so far has been written, including lines queued while waiting.
   * Never rejects (a failed line is logged by `writeLine`). Project deletion waits here before it
   * moves the folder: a line that lands afterwards would recreate the folder at the old path.
   */
  async settle(): Promise<void> {
    for (;;) {
      const pending = [...this.chains.values()];
      await Promise.all(pending);
      const now = [...this.chains.values()];
      if (now.length === pending.length && now.every((chain, index) => chain === pending[index])) return;
    }
  }

  /** Lines that could not be written since this writer was created (see `writeFailures`). */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  private enqueue(sessionKey: string, sessionId: string, record: unknown): void {
    if (!this.liveProject(projectIdOfSessionKey(sessionKey))) {
      // Dropped, not failed: the project is gone, and keeping the run going is this writer's contract.
      this.logger.warn("transcript.write.project-gone", { sessionId });
      return;
    }
    let filePath: string;
    try {
      filePath = this.resolvePath(sessionKey, sessionId);
    } catch (error) {
      // Session ID cannot form a path (e.g. contains a separator): log and skip. Never blocks the run.
      this.recordWriteFailure();
      this.logger.warn("transcript.write.failed", {
        sessionId,
        error: errorMessage(error),
      });
      return;
    }
    const task = (): Promise<void> => this.writeLine(sessionId, filePath, record);
    const previous = this.chains.get(filePath) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(filePath, next);
  }

  private async writeLine(sessionId: string, filePath: string, record: unknown): Promise<void> {
    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      this.rotateIfNeeded(sessionId, filePath, bytes);
      await appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
      this.sizes.set(filePath, (this.sizes.get(filePath) ?? 0) + bytes);
    } catch (error) {
      this.recordWriteFailure();
      this.logger.warn("transcript.write.failed", {
        sessionId,
        error: errorMessage(error),
      });
    }
  }

  /**
   * Rotates the file when an append would likely exceed the size limit.
   *
   * Compaction no longer deletes jsonl lines (it is now fixed as an append-only log for audit and
   * debugging), so this limit is the only mechanism that controls file size.
   *
   * A rotation failure does not block the append. Following this writer's fail-open principle,
   * transcript persistence never blocks a run. Instead of passing silently,
   * the reason is recorded as a structured log entry.
   */
  private rotateIfNeeded(sessionId: string, filePath: string, incomingBytes: number): void {
    const known = this.sizes.get(filePath);
    const current = known ?? (existsSync(filePath) ? statSync(filePath).size : 0);
    if (current + incomingBytes <= this.maxBytes) {
      this.sizes.set(filePath, current);
      return;
    }
    try {
      rotateFileKeepingAll(filePath);
      this.sizes.set(filePath, 0);
      this.logger.info("transcript.rotated", { sessionId, rotatedBytes: current });
    } catch (error) {
      this.sizes.set(filePath, current);
      this.logger.warn("transcript.rotate.failed", {
        sessionId,
        error: errorMessage(error),
      });
    }
  }
}
