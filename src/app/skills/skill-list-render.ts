/**
 * app/skills/skill-list-render.ts
 *
 * The text of the skill list a chat shows: `/skills list` (Telegram) and the "approved skills now" block that
 * follows an approval (T-1172). One function so the two never word the list differently.
 *
 * Project skills come from the project tier (active, needs re-approval, drafts); shared and bundled skills
 * follow as read-only lines (`readOnlySkills`), then the shared skills that lack a requirement (`unmetSkillLines`; a
 * project skill that does has such a line in place of its `✓`), then the bundled skills that are not in use, with the reason
 * (`builtinStateLine`, the CLI's own lines); without `builtinSkills` those are left out. A failure is returned as the service error, not thrown — the
 * caller words it (`/skills list` refuses; the approval block is simply left off).
 *
 * A name is a folder the model may have made, so each is written on one line with nothing hidden (T-2043); the returned
 * `listing` keeps the names as they are.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { BuiltinSkillAdmin } from "../../contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin, SkillListing, SkillServiceResult } from "../../contracts/skills/draft-admin.js";
import { ownerCommandText } from "../../core/commands/owner-command-text.js";
import { approvalLine } from "../../core/security/approval-display.js";
import { builtinStateLine } from "../../core/skills/builtin-skill-report.js";
import { readOnlySkills } from "../../core/skills/read-only-skills.js";
import { unmetSkillLines } from "../../core/skills/unmet-skill-lines.js";

export async function renderSkillList(
  skills: SkillDraftAdmin,
  sessionKey: string,
  locale: Locale,
  builtinSkills?: Pick<BuiltinSkillAdmin, "list">,
): Promise<SkillServiceResult<{ listing: SkillListing; text: string }>> {
  const result = skills.list(sessionKey);
  if (!result.ok) return result;
  const catalog = await skills.catalog(sessionKey);
  if (!catalog.ok) return catalog;
  const unmet = await skills.unmet(sessionKey);
  if (!unmet.ok) return unmet;
  const builtin = (await builtinSkills?.list(sessionKey)) ?? [];
  const { active, pending, needsReapproval, approvalRecordNewer } = result.value;
  const text = ownerCommandText(locale).skills;
  const readOnly = readOnlySkills(catalog.value);
  const blocked = new Set(needsReapproval);
  const lacking = unmetSkillLines(
    { active, blocked, unmet: unmet.value, builtin },
    { ...text.builtin, listUnmet: text.listUnmet },
  );
  const count = active.length - lacking.project.size + readOnly.length;
  // A newer build's record (T-1616): say why every project skill is off, and do not offer approve — it is refused here.
  const offLine = approvalRecordNewer ? text.listOffNewerRecord : text.listNeedsApproval;
  const lines = [
    count ? text.listActive(count) : text.listNone,
    ...(approvalRecordNewer ? [text.listRecordNewer] : []),
    ...active.map((n) => (blocked.has(n) ? offLine(approvalLine(n)) : lacking.project.get(n) ?? `  ✓ ${approvalLine(n)}`)),
    // Shared and bundled skills: listed so the list matches what the model uses; `/skills` cannot approve or delete them.
    ...readOnly.map((s) => (s.source === "user" ? text.listShared(approvalLine(s.name)) : text.listBundled(approvalLine(s.name)))),
    ...lacking.shared,
    ...builtin.flatMap((skill) => builtinStateLine(skill, text.builtin)),
  ];
  if (pending.length) {
    const header = approvalRecordNewer ? text.listPendingNewer(pending.length) : text.listPending(pending.length);
    lines.push("", header, ...pending.map((n) => `  • ${approvalLine(n)}`));
  }
  return { ok: true, value: { listing: result.value, text: lines.join("\n") } };
}

/** The approval line followed by the list: what every approval path appends. An unreadable list leaves the approval line alone. */
export async function approvedWithList(
  skills: SkillDraftAdmin,
  sessionKey: string,
  locale: Locale,
  approvedText: string,
  builtinSkills?: Pick<BuiltinSkillAdmin, "list">,
): Promise<string> {
  const rendered = await renderSkillList(skills, sessionKey, locale, builtinSkills);
  if (!rendered.ok) return approvedText;
  return `${approvedText}\n\n${ownerCommandText(locale).skills.approvedNow}\n${rendered.value.text}`;
}
