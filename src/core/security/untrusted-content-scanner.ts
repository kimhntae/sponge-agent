import type { ScanFinding, ScanResult } from "../../contracts/security/content-scan.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";
import { INJECTION_SIGNATURES, type InjectionSignature } from "./injection-signatures.js";

/**
 * Normalizes before scanning: NFKC (full-width→half-width, etc.) → strip zero-width chars → lowercase →
 * collapse whitespace runs to one space. Defeats case variants, split characters, and full-width bypasses.
 */
export function normalizeForScan(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Detects injection signatures in untrusted content. Pure function — no IO or throw.
 * severity is the highest severity among the findings.
 */
export function scanUntrustedContent(
  content: string,
  opts?: { signatures?: readonly InjectionSignature[] },
): ScanResult {
  return scanTexts([content], opts?.signatures ?? INJECTION_SIGNATURES);
}

/**
 * Detects injection signatures in a tool result. A string is scanned as it is. Anything else is scanned as the
 * JSON text the model may receive (`serialized`) and also as the strings it holds, read as written: in JSON a
 * line break or a tab is the two characters `\n` / `\t`, which whitespace collapsing cannot see, so the same
 * phrase was caught in a string result and missed inside an object (T-2041). Findings of all views are merged.
 *
 * `serialized` is passed by a caller that changed the JSON text before scanning (credential masking).
 * `unmarked` is the same result without the line marks the tool attached (`ToolCallHooks.onUnmarkedResult`); it is
 * read by the same rules and its findings are added, so it can only raise a verdict (T-2055). Marks that were in
 * the text already (a shell's `cat -n`, a quoted file) are not removed: any character can stand there.
 */
export function scanToolResult(
  result: unknown,
  options: { readonly serialized?: string; readonly unmarked?: unknown } = {},
): ScanResult {
  const views = viewsOf(result, options.serialized);
  if (options.unmarked !== undefined && options.unmarked !== result) views.push(...viewsOf(options.unmarked));
  return scanTexts(views, INJECTION_SIGNATURES);
}

function viewsOf(result: unknown, serialized: string = toolResultScanText(result)): string[] {
  return typeof result === "string" ? [serialized] : [serialized, ...plainViews(result)];
}

/**
 * The strings inside a non-string result, joined three ways so a phrase split over several fields is found:
 * every value in order; only the values that contain whitespace, so a title and a body stay adjacent when a
 * URL or a status sits between them; and the keys. Collected through `JSON.stringify`, so what is read here is
 * what gets serialized (`toJSON` applied, functions left out).
 */
function plainViews(result: unknown): string[] {
  const values: string[] = [];
  const keys: string[] = [];
  JSON.stringify(result ?? null, function (this: unknown, key: string, value: unknown) {
    if (key !== "" && !Array.isArray(this) && value !== undefined && typeof value !== "function") keys.push(key);
    if (typeof value === "string") values.push(value);
    return value;
  });
  const prose = values.filter((value) => /\s/.test(value));
  return [values.join("\n"), prose.join("\n"), keys.join("\n")];
}

function scanTexts(texts: readonly string[], signatures: readonly InjectionSignature[]): ScanResult {
  const normalized = texts.filter((text) => text !== "").map(normalizeForScan);
  const findings: ScanFinding[] = [];
  for (const sig of signatures) {
    if (normalized.some((text) => sig.pattern.test(text))) {
      findings.push({ signatureId: sig.id, severity: sig.severity });
    }
  }
  if (findings.length === 0) return { detected: false };

  const severity = findings.some((f) => f.severity === "high") ? "high" : "low";
  return { detected: true, severity, findings };
}

/** low severity: injects the content, wrapped in an untrusted-content wrapper. */
export function wrapUntrustedContent(content: string, findings: ScanFinding[]): string {
  const ids = findings.map((f) => f.signatureId).join(", ");
  return [
    fillTemplate(MODEL_COPY.results.untrustedContent.wrapperOpen, { ids }),
    content,
    MODEL_COPY.results.untrustedContent.wrapperClose,
  ].join("\n");
}

/** high severity: returns only a replacement string instead of the content (original excluded). */
export function formatBlockedResult(findings: ScanFinding[], source: string): string {
  const ids = findings.map((f) => f.signatureId).join(", ");
  return fillTemplate(MODEL_COPY.results.untrustedContent.blocked, { ids, source });
}

/**
 * A tool result as one text: a string as-is, anything else as JSON. The tool-result funnel masks and wraps this
 * text; the injection scan reads it together with the result's strings (`scanToolResult`).
 */
export function toolResultScanText(result: unknown): string {
  return typeof result === "string" ? result : JSON.stringify(result ?? null);
}
