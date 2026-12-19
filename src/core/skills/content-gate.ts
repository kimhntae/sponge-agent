/**
 * core/skills/content-gate.ts
 *
 * Injection verdict for skill content — **the single criterion shared by the loader and the
 * approval service**.
 *
 * **Why extracted**: this verdict was originally inlined in `scanDir` inside `platform/skills/loader.ts`.
 * If the approval command (`/skills approve`) duplicated the same verdict, the two criteria could diverge,
 * and a diverging criterion is a security defect in itself — approval passes but the loader excludes the
 * skill (the user sees it vanish without knowing why), or conversely the loader accepts what approval
 * could not block.
 *
 * The verdict rules are **identical** to those before extraction (zero behavior change):
 * - **metadata** (name·description) is injected directly into the system prompt, so it is excluded
 *   regardless of severity
 * - **body** excludes only high severity — a low body is wrapped by the `sanitizeToolResult`
 *   funnel when the agent reads it, so blocking it here would be over-blocking
 */
import { scanUntrustedContent } from "../security/untrusted-content-scanner.js";

export type SkillContentVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly signatureIds: readonly string[] };

export function evaluateSkillContent(parsed: {
  name: string;
  description: string;
  body: string;
}): SkillContentVerdict {
  const metaScan = scanUntrustedContent(`${parsed.name}\n${parsed.description}`);
  const bodyScan = scanUntrustedContent(parsed.body);
  const bodyBlocked = bodyScan.detected && bodyScan.severity === "high";

  if (!metaScan.detected && !bodyBlocked) return { ok: true };

  const signatureIds = [
    ...(metaScan.detected ? metaScan.findings.map((f) => f.signatureId) : []),
    ...(bodyBlocked ? bodyScan.findings.map((f) => f.signatureId) : []),
  ];
  return { ok: false, signatureIds };
}
