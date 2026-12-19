/**
 * adapters/tools/web-address-refusal.ts — What the model reads when an address is not opened (spec PM-33), in one
 * place for `web_fetch`, the shell and the schedule tools, so a refusal in one never reads as a hint to try another.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { WebAddressOutcome } from "../../contracts/security/web-grants.js";
import { approvalSite } from "../../core/security/approval-display.js";
import { fillTemplate } from "../../core/text/template.js";

const COPY = MODEL_COPY.results.webAddress;

/** Appended to the result when the user's lasting approval could not be written. */
export const WEB_APPROVAL_UNSAVED = COPY.unsaved;

export function webAddressRefusalText(refusal: Extract<WebAddressOutcome, { ok: false }>): string {
  const site = approvalSite(refusal.site);
  switch (refusal.reason) {
    case "denied":
      return fillTemplate(COPY.denied, { site });
    case "denied-before":
      return fillTemplate(COPY.deniedBefore, { site });
    case "unanswered":
      return fillTemplate(COPY.unanswered, { site });
    case "unavailable":
      return fillTemplate(COPY.noApproval, { site });
  }
}

export function notScheduledText(refusal: Extract<WebAddressOutcome, { ok: false }>): string {
  return fillTemplate(COPY.notScheduled, { reason: webAddressRefusalText(refusal) });
}
