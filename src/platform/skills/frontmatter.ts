import {
  hasForeignGateDeclaration,
  isSkillMetadata,
  type SkillMetadata,
} from "../../contracts/skills/types.js";
import type { MetadataFailureReason } from "../../contracts/skills/draft-admin.js";

export type ParsedFrontmatter = {
  name: string;
  description: string;
  body: string;
  metadata: SkillMetadata;
};

export type FrontmatterFailure =
  /** The `---` block is missing or not closed. */
  | { readonly kind: "no_frontmatter" }
  /** The name or description is missing. */
  | { readonly kind: "missing_required"; readonly missing: readonly ("name" | "description")[] }
  /** A `metadata` declaration exists but cannot be parsed. Gating would be lost, so fail closed. */
  | { readonly kind: "malformed_metadata"; readonly reason: MetadataFailureReason };

export type FrontmatterResult =
  | { readonly ok: true; readonly value: ParsedFrontmatter }
  | { readonly ok: false; readonly failure: FrontmatterFailure };

/**
 * Parses the YAML frontmatter of a SKILL.md.
 *
 * **If `metadata` is broken, the whole skill is rejected (fail-closed).** Previously a JSON parse
 * failure was swallowed by `catch {}` and `{}` was returned. An empty metadata reads as
 * "no requirements = always eligible" in `isEligible`, so a single typo in the `metadata` line
 * **removed gating entirely**, and the skill was exposed in an environment with neither `gh` nor
 * `GOOGLE_CALENDAR_REFRESH_TOKEN`. All five bundled skills are gated by this line, so a silent
 * failure was a silent bypass.
 *
 * "No declaration at all" (`{}` — a skill with no intent to gate) and "declared but not
 * interpretable" must be kept apart. Only the former passes.
 *
 * The namespace is `sponge`. Unknown top-level keys are allowed to coexist with other tools, but a
 * gate declaration under any other key is **explicitly rejected**. Ignoring it would drop `requires`
 * and make the skill always eligible, which is the same failure fixed just above.
 *
 * Callers cannot **ignore the failure**. The function returns a discriminated union instead of
 * `null`, so the value cannot be reached without narrowing `ok`. This is why fail-closed holds
 * even when new callers are added.
 */
export function parseFrontmatter(content: string): FrontmatterResult {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return failure({ kind: "no_frontmatter" });

  const end = lines.indexOf("---", 1);
  if (end === -1) return failure({ kind: "no_frontmatter" });

  const block = lines.slice(1, end).join("\n");
  const body = lines.slice(end + 1).join("\n").trim();

  const fields = parseKeyValueLines(block);

  const name = fields["name"]?.trim();
  const description = fields["description"]?.trim();
  const missing = [
    ...(name ? [] : (["name"] as const)),
    ...(description ? [] : (["description"] as const)),
  ];
  if (!name || !description) return failure({ kind: "missing_required", missing });

  const metadata = parseMetadata(fields["metadata"]);
  if (!metadata.ok) {
    return failure({ kind: "malformed_metadata", reason: metadata.reason });
  }

  return {
    ok: true,
    value: { name, description, body, metadata: metadata.value },
  };
}

/**
 * Returns the raw value of the `metadata:` frontmatter line, exactly as written, or `undefined` when the
 * frontmatter has no such line.
 *
 * It does not parse or normalize: `skill_update` copies the line into its draft verbatim, so a re-serialized
 * line (reordered keys, changed spacing) would show a change nobody made, and a broken line would be
 * silently "fixed" instead of failing closed at approval. Only the frontmatter block is read; a
 * `metadata:` line in the body is ignored.
 */
export function extractMetadataLine(content: string): string | undefined {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return undefined;
  const end = lines.indexOf("---", 1);
  if (end === -1) return undefined;
  return parseKeyValueLines(lines.slice(1, end).join("\n"))["metadata"];
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

const failure = (f: FrontmatterFailure): FrontmatterResult => ({ ok: false, failure: f });

function parseKeyValueLines(block: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key) fields[key] = value;
  }
  return fields;
}

type MetadataParse =
  | { readonly ok: true; readonly value: SkillMetadata }
  | { readonly ok: false; readonly reason: MetadataFailureReason };

function parseMetadata(raw: string | undefined): MetadataParse {
  // No declaration at all — the skill has no gating intent, so it passes.
  if (raw === undefined) return { ok: true, value: {} };
  if (raw.trim() === "") return { ok: false, reason: "empty" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The raw parse error is discarded, since Node's message includes part of the input verbatim.
    // The cause is still passed as `reason`, so no information is lost.
    return { ok: false, reason: "invalid_json" };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "not_an_object" };
  }
  // A gate declaration outside our key (at the top level or under another key) is checked **before** the
  // schema. Checked later, it would be lumped into `schema_mismatch` and lose what needs fixing. There is no option to ignore it silently:
  // unknown top-level keys are allowed, so ignoring it would drop `requires` and make it always eligible.
  if (hasForeignGateDeclaration(parsed)) {
    return { ok: false, reason: "foreign_gate" };
  }
  // Only shape validation actually closes this gap. `{"sponge":{"requires":{"env":null}}}` is a valid
  // JSON object, but `isEligible` ignores the env requirement entirely. `{"bins":42}` throws during
  // iteration and aborts loading of all skills. Misspelled keys (a typo of `bins`) are caught here too:
  // we own everything inside `sponge`, so the check is strict.
  if (!isSkillMetadata(parsed)) {
    return { ok: false, reason: "schema_mismatch" };
  }
  return { ok: true, value: parsed };
}

