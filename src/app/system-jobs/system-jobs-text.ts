/**
 * app/system-jobs/system-jobs-text.ts
 *
 * What the owner reads when a system job keeps failing: one line naming the job (its registered id, the
 * same name `sponge gateway status` shows), where it runs (a project, or global), the streak and the last
 * reason, and that sponge retries on its own. The reason is error text and can be long or span lines, so
 * it is flattened to one line and cut at `FAILURE_REASON_MAX_CHARS`.
 *
 * The words are in `contracts/copy/<locale>/system-jobs.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";

/** Longest last-failure reason carried in the alert line. */
export const FAILURE_REASON_MAX_CHARS = 200;

function oneLineReason(reason: string): string {
  const flat = reason.replace(/\s+/g, " ").trim();
  return flat.length > FAILURE_REASON_MAX_CHARS ? `${flat.slice(0, FAILURE_REASON_MAX_CHARS - 1)}…` : flat;
}

function build(locale: Locale) {
  const c = CATALOGS[locale].systemJobs;
  return {
    /** `projectId` is undefined for a global job. */
    failureAlert: (job: string, projectId: string | undefined, failures: number, reason: string | undefined): string => {
      const given = reason === undefined ? "" : oneLineReason(String(reason));
      const values = { job, failures, reason: given === "" ? c.unknownReason : given };
      return projectId !== undefined
        ? fillTemplate(c.failureAlertProject, { ...values, project: projectId })
        : fillTemplate(c.failureAlertGlobal, values);
    },
  };
}

const BY_LOCALE = mapLocales(build);

export const systemJobText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];
