/**
 * contracts/cron/watch-cursor.ts
 *
 * The file that remembers, per job, when its last **successful** run started — the cursor a `watch`
 * job compares file mtimes against (`core/cron/watch.ts`). One file per project, next to the job file
 * (`state/projects/<id>/cron-watch.json`).
 *
 * **Why it is not in the job file**: the job file holds definitions only; runtime state stays out of it
 * (`persisted.ts` header). A cursor is runtime state that changes on every successful run.
 *
 * Losing it is cheap — the job runs once more — so a file that fails this check is not quarantined the
 * way a broken job file is; the next successful run overwrites it.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { persistedFormat } from "../persisted-format.js";

export const WATCH_CURSOR_FILE_VERSION = 1;

export const WatchCursorFileSchema = Type.Object(
  {
    version: Type.Literal(WATCH_CURSOR_FILE_VERSION),
    /** Job id → start time (epoch ms) of its last successful run. */
    cursors: Type.Record(Type.String({ minLength: 1 }), Type.Number({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type WatchCursorFile = Static<typeof WatchCursorFileSchema>;

export const parseWatchCursorFile = parserFor(WatchCursorFileSchema);

/** How the store reads the file — the newer-file rule included (`contracts/persisted-format.ts`). */
export const watchCursorFileFormat = persistedFormat(WatchCursorFileSchema);
