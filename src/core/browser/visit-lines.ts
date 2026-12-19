/**
 * core/browser/visit-lines.ts
 *
 * The text of `/browser history` (T-1501): one line per visit log entry, newest first, the same on every surface
 * (the CLI and Telegram show the service's text as is). Pure — the labels come from the copy catalog and the time
 * is shown in the gateway machine's local time, like the daily log. The element's kind and label are the page's words, so they
 * are written the way an approval window writes them (T-2039), lines kept from before that included.
 */
import type { VisitBlockReason, VisitLine, VisitPressBy, VisitRun, VisitWindowKind } from "../../contracts/browser/visit-log.js";
import { approvalName } from "../security/approval-display.js";

/** How many lines `/browser history` shows. */
export const VISIT_HISTORY_LIMIT = 30;

/** The longest address shown on one line; the stored one is longer only for very long paths. */
export const VISIT_SHOWN_ADDRESS_MAX = 80;

export type VisitLineLabels = {
  readonly window: Readonly<Record<VisitWindowKind, string>>;
  readonly run: Readonly<Record<VisitRun, string>>;
  readonly opened: string;
  readonly blocked: string;
  /** A press in the logged-in window (T-1859), by how it went ahead. */
  readonly pressed: Readonly<Record<VisitPressBy, string>>;
  readonly reason: Readonly<Record<VisitBlockReason, string>>;
  /** Shown for an address that was not a web address at all (stored empty). */
  readonly noAddress: string;
};

export function formatVisitLines(lines: readonly VisitLine[], labels: VisitLineLabels): string[] {
  return lines.map((line) => formatVisitLine(line, labels));
}

export function formatVisitLine(line: VisitLine, labels: VisitLineLabels): string {
  const where = [localTime(line.at), `${labels.window[line.window]}·${labels.run[line.run]}`];
  if (line.outcome === "pressed" && line.press !== undefined) {
    const { kind, label, by } = line.press;
    return [...where, labels.pressed[by], `${approvalName(kind, Number.MAX_SAFE_INTEGER)} ${JSON.stringify(approvalName(label, Number.MAX_SAFE_INTEGER))}`, shownAddress(line.address, labels)].join("  ");
  }
  const outcome =
    line.outcome === "opened"
      ? labels.opened
      : line.reason !== undefined
        ? `${labels.blocked}(${labels.reason[line.reason]})`
        : labels.blocked;
  return [...where, outcome, shownAddress(line.address, labels)].join("  ");
}

function shownAddress(address: string, labels: VisitLineLabels): string {
  if (address === "") return labels.noAddress;
  return address.length > VISIT_SHOWN_ADDRESS_MAX ? `${address.slice(0, VISIT_SHOWN_ADDRESS_MAX - 1)}…` : address;
}

function localTime(iso: string): string {
  const at = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}
