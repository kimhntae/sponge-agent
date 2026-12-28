/**
 * Pure part of the `/skills` command: payload narrowing, display-mode choice, and output assembly.
 *
 * `index.ts` is a side-effect bundle attached to the Gateway at module load, so tests cannot import it.
 * Decisions live here; `refreshSkillCatalog` in `index.ts` only performs the RPC round trip and the output.
 */
import type { SkillCatalogEntry } from "../../adapters/channels/cli/slash-handler.js";
import type { BuiltinPickerEntry, LayerSkillEntry, SkillPickerEntry } from "../../adapters/channels/cli/components/SkillPicker.js";
import type { CommandText } from "./command-text.js";
import { asRecord, isRecord } from "../../contracts/parse.js";
import { approvalDocument, approvalLine } from "../../core/security/approval-display.js";
import type { BuiltinSkillItem } from "../../contracts/skills/builtin-admin.js";
import { builtinStateLine } from "../../core/skills/builtin-skill-report.js";
import type { ReadOnlySkill } from "../../core/skills/read-only-skills.js";

/** The answer to `/skills on|off`, worded as Telegram words it. */
export { formatSkillSwitched } from "../../core/skills/builtin-skill-report.js";

type SkillsText = CommandText["skills"];

/**
 * Narrows the `entries` of a `skill.list` response to picker items. Drops malformed items,
 * so one item does not break the whole picker when the Gateway and CLI run different versions.
 * Active items named in the same reply's `needsReapproval` get the flag, so the picker marks them as
 * the text list does; without a readable field every item shows unflagged. While the reply says a newer build wrote
 * the approval record (`approvalRecordNewer`, T-1616), those items carry that mark instead of "needs approval".
 */
export function parseSkillEntries(payload: Record<string, unknown>): LayerSkillEntry[] {
  const raw = payload["entries"];
  if (!Array.isArray(raw)) return [];
  const blocked = namesOf(payload["needsReapproval"]);
  const recordNewer = readApprovalRecordNewer(payload);
  const entries: LayerSkillEntry[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) continue;
    const { name, tier, description } = item;
    if (typeof name !== "string" || (tier !== "active" && tier !== "pending")) continue;
    const entry: LayerSkillEntry = typeof description === "string" ? { name, tier, description } : { name, tier };
    if (tier === "active" && blocked.has(name)) {
      if (recordNewer) entry.offByNewerRecord = true;
      else entry.needsApproval = true;
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Whether a `skill.list` reply says a newer build wrote the approval record (T-1616). Anything but `true` — an older
 * Gateway sends no field — reads as no, so the list keeps the wording it had.
 */
export function readApprovalRecordNewer(payload: unknown): boolean {
  return asRecord(payload)?.["approvalRecordNewer"] === true;
}

/** Keeps only the string names of a `needsReapproval` field; anything else counts as absent. */
function namesOf(raw: unknown): ReadonlySet<string> {
  if (!Array.isArray(raw)) return new Set();
  return new Set((raw as unknown[]).filter((n): n is string => typeof n === "string"));
}

/**
 * Reads the `catalog` of a `skill.list` response: every skill the session's model sees (project, shared,
 * bundled), which feeds `/help` and typeahead. Not `entries`: those are the project tier `/skills` manages,
 * so shared and bundled skills were missing from the screen while the model used them (T-284).
 * Malformed items are dropped one by one. `undefined` means the field is absent or not a list.
 */
export function parseSkillCatalog(payload: unknown): SkillCatalogEntry[] | undefined {
  const raw = asRecord(payload)?.["catalog"];
  if (!Array.isArray(raw)) return undefined;
  const catalog: SkillCatalogEntry[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) continue;
    const { name, description, source } = item;
    if (typeof name !== "string" || name === "") continue;
    const entry: SkillCatalogEntry = typeof description === "string" ? { name, description } : { name };
    // An unknown tier is dropped, not the entry: typeahead still needs the name, and the skill list then
    // leaves it out of the read-only lines rather than guess its tier.
    if (source === "project" || source === "user" || source === "bundled") entry.source = source;
    catalog.push(entry);
  }
  return catalog;
}

/**
 * Hands a `skill.list` response's catalog to the screen. Without a catalog the previous list stays and a
 * warning is logged, so a reply without one shows up in the log instead of as an empty list.
 */
export function applySkillCatalog(
  payload: unknown,
  deps: {
    readonly setCatalog: (skills: SkillCatalogEntry[]) => void;
    readonly warn: (event: string, data: Record<string, unknown>) => void;
  },
): void {
  const catalog = parseSkillCatalog(payload);
  if (catalog === undefined) {
    deps.warn("cli.skill.catalog.missing", { reason: "skill.list reply has no catalog" });
    return;
  }
  deps.setCatalog(catalog);
}

/**
 * Bare `/skills`: shows the picker only when it can be shown (TTY) and there is something to pick;
 * otherwise shows a text list.
 */
export function chooseSkillListView(entries: readonly SkillPickerEntry[], canShowPicker: boolean): "picker" | "text" {
  return canShowPicker && entries.length > 0 ? "picker" : "text";
}

/**
 * Text list for `/skills list` and for the picker fallback. Active skills in `needsReapproval` (folders with no
 * approval record, which the agent does not see) get a warning line instead of `✓`. `readOnly` are the shared and bundled skills
 * the model also uses (`readOnlySkills`); they follow the project ones with their tier and no `✓`, since
 * `/skills` cannot approve or delete them. `approvalRecordNewer` (a newer build wrote the approval record, T-1616)
 * adds the line saying why every project skill is off and words the off lines without the approve command.
 * `builtin` adds the bundled skills that are not in use — turned off, or lacking a requirement — with the reason; the
 * ones in use are already among `readOnly`.
 * A name is a folder the model may have made, so each is written on one line with nothing hidden (T-2043).
 */
export function formatSkillList(
  active: readonly string[],
  pending: readonly string[],
  text: SkillsText,
  needsApproval: readonly string[] = [],
  readOnly: readonly ReadOnlySkill[] = [],
  approvalRecordNewer = false,
  builtin: readonly BuiltinSkillItem[] = [],
): string {
  const blocked = new Set(needsApproval);
  const lines: string[] = [];
  const count = active.length + readOnly.length;
  const offLine = approvalRecordNewer ? text.listOffNewerRecord : text.listNeedsApproval;
  lines.push(count ? text.listActive(count) : text.listNone);
  if (approvalRecordNewer) lines.push(text.listRecordNewer);
  lines.push(...active.map((n) => (blocked.has(n) ? offLine(approvalLine(n)) : `  ✓ ${approvalLine(n)}`)));
  lines.push(...readOnly.map((s) => (s.source === "user" ? text.listShared(approvalLine(s.name)) : text.listBundled(approvalLine(s.name)))));
  lines.push(...builtin.flatMap((skill) => builtinStateLine(skill, text)));
  if (pending.length) {
    lines.push("", approvalRecordNewer ? text.listPendingNewer(pending.length) : text.listPending(pending.length));
    lines.push(...pending.map((n) => `  • ${approvalLine(n)}`));
  }
  return lines.join("\n");
}

/** A bundled skill as a picker row; the picker words what it lacks. */
export function builtinPickerEntry(skill: BuiltinSkillItem): BuiltinPickerEntry {
  const unmet = skill.missingBins.length + skill.missingEnvs.length > 0
    ? { bins: skill.missingBins, envs: skill.missingEnvs }
    : undefined;
  return {
    tier: "builtin",
    name: skill.name,
    enabled: skill.enabled,
    ...(skill.description !== undefined ? { description: skill.description } : {}),
    ...(unmet !== undefined ? { unmet } : {}),
    ...(skill.shadowedBy !== undefined ? { shadowedBy: skill.shadowedBy } : {}),
  };
}

/**
 * Output of `/skills show`. For a draft, appends the approve command, because approving is
 * the next step after the user picks a draft in the picker. The file is shown as a document (`approvalDocument`):
 * a line of it cannot pass for the approve line below it.
 */
export function formatSkillShow(name: string, tier: string | undefined, body: string, text: SkillsText): string {
  const shownName = approvalLine(name);
  const source = approvalDocument(body).join("\n");
  // An unknown tier (an older server) reads as a draft, the way it did before the read-only tiers existed.
  if (tier === "user" || tier === "bundled") return `${text.showHeaderReadOnly(tier === "user", shownName)}\n${source}`;
  const isDraft = tier !== "active";
  const shown = `${text.showHeader(isDraft, shownName)}\n${source}`;
  return isDraft ? `${shown}\n\n${text.approveHint(shownName)}` : shown;
}
