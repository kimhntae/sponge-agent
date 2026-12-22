/**
 * core/cron/block-reason.ts
 *
 * Reads a tool refusal (layer and rule, `ToolDenial`) for the `cron_create` pre-check — pure, no IO.
 *
 * Two questions, answered from the refusal's structure, never from its sentence:
 * - **Why was it refused**, in words the user can act on (`CronBlockReason`). A rule is more precise
 *   than the layer that carried it, so the rule is looked at first. The logged-in window has its own reason
 *   because no approval opens it in a scheduled run, unlike a site without a persistent approval (T-2161).
 * - **Was it a write to a persistent layer** — the personal layer (memory) or the instruction layer
 *   (`PROJECT.md`, `skills/`), the files later sessions read as memory or obey as instructions. The file
 *   tools are refused by the `personal-write` layer or the path rules; `bash` only by the path rules, so
 *   both shapes count. Writes to sponge's config or state (`write-carved-out`) are not persistent layers.
 */
import type { CronBlockReason } from "../../contracts/cron/dry-run.js";
import type { ToolDenial } from "../../contracts/tools/registry.js";

export function blockReasonOf(denial: ToolDenial): CronBlockReason {
  switch (denial.rule) {
    case "write-instruction":
      return "instruction-write";
    case "write-personal":
    case "read-personal":
      return "personal";
    case "outside":
    case "third-party-outside":
      return "outside-path";
    case "scheduled-logged-in":
      return "browser-logged-in";
    case "scheduled-not-persistent":
      return "browser-site";
    default:
      break;
  }
  switch (denial.layer) {
    case "personal-write":
    case "personal-read":
      return "personal";
    case "trust-clamp":
      return "scheduled-tool";
    case "browser-access":
      return "browser-site";
    default:
      return "policy";
  }
}

export function isPersistentLayerWrite(denial: ToolDenial): boolean {
  return (
    denial.layer === "personal-write" || denial.rule === "write-instruction" || denial.rule === "write-personal"
  );
}
