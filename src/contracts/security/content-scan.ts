import type { InputTrust } from "../projects/context.js";

export type ScanSeverity = "high" | "low";

export interface ScanFinding {
  signatureId: string;
  severity: ScanSeverity;
}

/** severity = highest severity among the findings (high > low). */
export type ScanResult =
  | { detected: false }
  | { detected: true; severity: ScanSeverity; findings: ScanFinding[] };

export interface InjectionScanConfig {
  /** Enabled when unset (fail-secure default). */
  enabled?: boolean;
}

/**
 * Result of screening one inbound channel message. `blocked`: do not process it any further.
 * `deliver`: go on with `message` — the original text, or the wrapped text when a lower-severity
 * signature matched.
 */
export type InboundScreenResult = { kind: "blocked" } | { kind: "deliver"; message: string };

/** What a channel hands over for one inbound message. */
export interface InboundScreenInput {
  /** The message text exactly as it arrived. */
  text: string;
  /** Trust of the input, from the session-trust decision of the turn. */
  trust: InputTrust;
  /** Whether the sender passed on a message instead of typing it. A channel with no forwarding says false. */
  forwarded: boolean;
  /** Session the message goes to — logged with every finding. */
  sessionKey: string;
}

/**
 * The inbound injection scan a channel calls, already bound to the scan settings and the channel's
 * logger by the assembly code. Channels depend on this type, not on the procedure in `app/auto-reply/`.
 */
export type InboundScreen = (input: InboundScreenInput) => InboundScreenResult;
