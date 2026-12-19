/**
 * app/cron/session-key.ts
 *
 * Builds the session key that a cron job **runs in**.
 *
 * The key carries only identity; the delivery address (origin channel) is not included.
 * Appending routing to the key would fuse "who this job is" and "where its result goes"
 * into one string, so changing the chat room would break the session history, and the
 * delivery target could not be changed on its own.
 * The origin is stored separately as a `CronDeliveryTarget`.
 */
import { storeSessionKey } from "../../core/routing/session-key.js";
import { CRON_REST_PREFIX } from "../../core/routing/session-key-utils.js";

/**
 * `project:<projectId>:cron:<jobSlug>`.
 *
 * `jobSlug` is the job id with the `cron:` prefix stripped **once**. The id the tool creates
 * is already in the form `cron:<uuid>`, so appending it as-is would produce `cron:cron:<uuid>`.
 *
 * Deterministic: the same (projectId, jobId) always yields the same key, so a job's session
 * persists across runs (requirement G4).
 */
export function buildCronSessionKey(projectId: string, jobId: string): string {
  const trimmed = jobId.trim();
  const slug = trimmed.toLowerCase().startsWith(CRON_REST_PREFIX)
    ? trimmed.slice(CRON_REST_PREFIX.length)
    : trimmed;
  return storeSessionKey({ projectId, rest: `${CRON_REST_PREFIX}${slug}` });
}
