/**
 * entrypoints/sponge/commands/doctor.ts — `sponge doctor`: find removed tool names left in the user's own
 * instructions and say what to use instead.
 *
 * Guidance only, never a fix (user decision 2026-11-11): the user edits their files. It runs on demand, not
 * at startup. Exit code 1 when anything was found or a file could not be read (an unread file may hold a
 * stale name, so the folder is not reported clean); 0 otherwise.
 *
 * It also lists the config entries the Gateway skips because a field has the wrong type (T-1523) — the same
 * reading the Gateway logs at start, so a user sees why a provider or Telegram stays off. These count as found.
 *
 * When the project list itself cannot be read it also says what that stops — every project's distillation,
 * retention and missed-notification keeping (T-1520). The file is never touched.
 *
 * It also names the files kept read-only because of their format — a newer build's, unknown fields, or an older
 * one not moved — in the words of the Gateway's start notice, which an owner without Telegram never gets (T-1760).
 * These count as found; a scan for them that fails counts as a file that could not be read.
 *
 * It also shows what the running Gateway's status board reports (T-1824) — failed writes and damaged stores live only
 * in its memory, so doctor asks it. The notices doctor already reads from the files itself (the project list, the
 * files kept read-only for their format) are left out, so nothing is said twice. These count as found. A Gateway
 * that cannot be asked gets an information line that never changes the exit code — doctor also runs with none up.
 *
 * It also says whether the browser tools can run on this machine (T-046 D13) — information only: a user who never
 * uses the browser must not see doctor fail, so the line never changes the exit code.
 */
import { RETIRED_TOOLS } from "../../../contracts/tools/retired-tools.js";
import { findRetiredToolMentions } from "../../../core/tools/retired-tool-mentions.js";
import type { UserTextScan } from "../../../platform/doctor/user-text-sources.js";
import type { SpongeText } from "../sponge-text.js";
import type { BrowserAvailability } from "../../../platform/browser/chrome-locate.js";
import { configIssuePath, type ConfigEntryIssue } from "../../../contracts/config/provider-channel-config.js";
import { dataLayout } from "../../../core/config/data-layout.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { NewerFormatFiles } from "../../../platform/config/newer-format-files.js";
import { STATUS_NOTICE_ID, type StatusNotice } from "../../../contracts/gateway/status-notices.js";

export interface DoctorCommandDeps {
  readonly dataDir: string;
  readonly scan: (dataDir: string) => UserTextScan;
  readonly text: SpongeText["doctor"];
  readonly stdout: (text: string) => void;
  /** Config entries skipped for a wrong field type, read by the entrypoint. Absent: no config lines. */
  readonly configIssues?: { readonly file: string; readonly issues: readonly ConfigEntryIssue[] };
  /** Files kept read-only because of their format, collected by the entrypoint. Absent: not checked. */
  readonly newerFormat?: NewerFormatFiles;
  /** Where Chrome is, found by the entrypoint. Absent: no browser line. */
  readonly browser?: BrowserAvailability;
  /**
   * The running Gateway's status notices, asked by the entrypoint; `"unreachable"` when it could not be asked.
   * Absent: not asked, no lines.
   */
  readonly gatewayNotices?: readonly StatusNotice[] | "unreachable";
}

/** The Gateway's notices doctor reads from the files itself, above — left out of the Gateway's lines. */
const READ_BY_DOCTOR: ReadonlySet<string> = new Set([STATUS_NOTICE_ID.projectRegistry, STATUS_NOTICE_ID.newerFormat]);

/** Shown in place of a project name when the project list itself could not be read. */
const NO_PROJECT = "-";

export function runDoctorCommand(deps: DoctorCommandDeps): number {
  const { text } = deps;
  const { sources, unreadable, registryUnreadable } = deps.scan(deps.dataDir);
  const names = RETIRED_TOOLS.map((tool) => tool.name);
  const lines: string[] = [text.header(deps.dataDir)];

  let hits = 0;
  for (const source of sources) {
    const location =
      source.location.kind === "cron-job" ? text.cronLocation(source.location.jobName) : source.location.path;
    for (const mention of findRetiredToolMentions(source.text, names)) {
      hits += 1;
      lines.push(text.hit(source.project ?? text.shared, location, mention.line, mention.name, text.replacements[mention.name]));
    }
  }
  for (const entry of unreadable) {
    lines.push(text.unreadable(entry.shared ? text.shared : (entry.project ?? NO_PROJECT), entry.path, entry.reason));
  }
  // The line above names the file; this one says what it stops (T-1520). Already counted through `unreadable`.
  if (registryUnreadable) lines.push(text.registryUnreadable(dataLayout(deps.dataDir).projectRegistryFile));

  const configIssues = deps.configIssues?.issues ?? [];
  for (const issue of configIssues) {
    lines.push(text.configInvalid(deps.configIssues?.file ?? "", configIssuePath(issue)));
  }

  const newerFiles = deps.newerFormat?.files ?? [];
  const scanError = deps.newerFormat?.scanError;
  if (newerFiles.length > 0) lines.push(`${text.newerFormatFiles(newerFiles)}\n`);
  if (scanError !== undefined) {
    const { stateDir } = dataLayout(deps.dataDir);
    lines.push(text.unreadable(NO_PROJECT, stateDir, errorMessage(scanError)));
  }

  const gatewayNotices =
    deps.gatewayNotices === undefined || deps.gatewayNotices === "unreachable"
      ? []
      : deps.gatewayNotices.filter((notice) => !READ_BY_DOCTOR.has(notice.id));
  if (gatewayNotices.length > 0) {
    lines.push(text.gatewayNotices);
    for (const notice of gatewayNotices) lines.push(`${notice.text}\n`);
  }

  const clean =
    hits === 0 &&
    unreadable.length === 0 &&
    configIssues.length === 0 &&
    newerFiles.length === 0 &&
    scanError === undefined &&
    gatewayNotices.length === 0;
  lines.push(clean ? text.clean : text.footer);
  if (deps.gatewayNotices === "unreachable") lines.push(text.gatewayUnreachable);
  if (deps.browser) {
    lines.push(
      deps.browser.ok
        ? text.browserReady(deps.browser.chromePath)
        : text.browserUnavailable(text.browserReasons[deps.browser.reason]),
    );
  }
  deps.stdout(lines.join(""));
  return clean ? 0 : 1;
}
