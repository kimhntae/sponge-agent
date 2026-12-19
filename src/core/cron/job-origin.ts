/**
 * core/cron/job-origin.ts
 *
 * Which session scheduled a cron job, and so which project it belongs to — pure functions, no IO.
 *
 * The scheduler (where the job runs, ownership checks, delivery fallback) and the job store (which
 * project file holds the job) must agree, or a job would run in one project while being saved in
 * another. They used to read the origin in two slightly different ways (one trimmed and fell back on
 * blank keys, the other did not); this module is the one rule both call.
 */
import { normalizeStoreSessionKey, type StoreSessionKey } from "../routing/session-key.js";
import { describeSessionKey } from "../routing/session-key-view.js";
import { CRON_REST_PREFIX } from "../routing/session-key-utils.js";

/** The fields of a job these rules read — the same in the scheduler's job and the persisted record. */
export interface JobOriginFields {
  readonly id: string;
  readonly sessionKey?: string | undefined;
  readonly origin?: { readonly sessionKey?: string | undefined } | undefined;
}

/**
 * Key of the session that created the job: the origin key, else the run session key (a blank key counts
 * as missing), else `cron:<id>`. It goes through the same normalization as `runtime.run()`, so a
 * shortened key resolves the way the runtime resolves it.
 */
export function resolveJobOriginSessionKey(job: JobOriginFields): StoreSessionKey {
  const raw = job.origin?.sessionKey?.trim() || job.sessionKey?.trim();
  return normalizeStoreSessionKey(raw || `${CRON_REST_PREFIX}${job.id}`);
}

/** The project the job belongs to — the project of its origin key. */
export function resolveJobProjectId(job: JobOriginFields): string {
  return describeSessionKey(resolveJobOriginSessionKey(job)).projectId;
}
