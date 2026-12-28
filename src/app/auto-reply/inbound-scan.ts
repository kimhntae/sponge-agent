/**
 * app/auto-reply/inbound-scan.ts
 *
 * The injection scan of an inbound channel message — the one procedure every channel calls, so no
 * channel copies the condition, the logs or the wrapping (copying the condition per channel would let
 * the trust root widen silently in a new channel). Channels cannot import `app`, so they receive it as
 * the contract `InboundScreen`, bound to the scan settings and their logger by the assembly code.
 *
 * - Only input the owner types right now skips the scan: the session is the trust root (`isTrustRoot`) and the
 *   message is not forwarded. A forwarded message is not the owner's words, so it is scanned like anyone else's
 *   (T-2256); the session's trust stays what it is. The kill-switch (`enabled: false`) skips the scan too.
 *   Everything else is scanned. Core owns the verdict; this file only chains it.
 * - A high-severity finding blocks the message (warn log). Any other finding wraps the text as untrusted
 *   (info log). The caller shows the block in its own words and stops handling the message.
 *
 * **Call order is the caller's security contract**: call this before answering any open wait (approval
 * reply, a pending question, a held message). A held message later runs as it was screened here, and an
 * answer is taken as it is, so screening later would let a non-owner's text in a shared chat flow in
 * unchecked. A block consumes nothing, so an open question stays open.
 */
import type {
  InboundScreen,
  InboundScreenInput,
  InboundScreenResult,
  InjectionScanConfig,
} from "../../contracts/security/content-scan.js";
import { isTrustRoot } from "../../core/routing/session-trust.js";
import { scanUntrustedContent, wrapUntrustedContent } from "../../core/security/untrusted-content-scanner.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

export function screenInboundText(
  input: InboundScreenInput & { scan: InjectionScanConfig | undefined },
  logger?: StructuredLogger,
): InboundScreenResult {
  const { text, trust, forwarded, scan: config, sessionKey } = input;
  if (config?.enabled === false || (isTrustRoot(trust) && !forwarded)) return { kind: "deliver", message: text };
  const scan = scanUntrustedContent(text);
  if (!scan.detected) return { kind: "deliver", message: text };
  const signatureIds = scan.findings.map((f) => f.signatureId);
  if (scan.severity === "high") {
    logger?.warn("security.injection.channel_blocked", { sessionKey, signatureIds });
    return { kind: "blocked" };
  }
  logger?.info("security.injection.channel_wrapped", { sessionKey, signatureIds });
  return { kind: "deliver", message: wrapUntrustedContent(text, scan.findings) };
}

/** Binds the procedure to one channel's scan settings and logger — what the assembly code hands a channel. */
export function bindInboundScreen(scan: InjectionScanConfig | undefined, logger?: StructuredLogger): InboundScreen {
  return (input) => screenInboundText({ ...input, scan }, logger);
}
