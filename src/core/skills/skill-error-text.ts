/**
 * core/skills/skill-error-text.ts
 *
 * Why a skill draft could not be listed, shown or approved, as a sentence for the user. One copy for
 * every surface: the gateway's `skill.*` RPC puts it in the error `message`, and the owner command
 * service answers Telegram's `/skills` with it, so a refusal (an injection verdict above all) reads the
 * same wherever the owner approves. The words are in
 * `contracts/copy/<locale>/skill-error.json`; this file only binds them.
 *
 * Exposing the signature IDs of an `injection` refusal is intentional: unlike the loader's silent
 * exclusion, approval is an action the user explicitly requested, so they must be told why it was
 * blocked. The raw body text is never included.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import type { MetadataFailureReason, SkillApproveError } from "../../contracts/skills/draft-admin.js";
import { fillTemplate } from "../text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].skillError;
  return {
    invalidName: c.invalidName,
    notFound: c.notFound,
    parseFailed: c.parseFailed,
    /** The metadata line decides the skill's run requirements, so a broken one is never activated. */
    malformedMetadata: (reason: string): string => fillTemplate(c.malformedMetadata, { reason }),
    injection: (signatureIds: string): string => fillTemplate(c.injection, { signatureIds }),
    io: (message: string): string => fillTemplate(c.io, { message }),
    /** A newer build wrote the approval record: nothing is changed here, and the record is not to be deleted. */
    approvalRecordNewer: c.approvalRecordNewer,
    notBuiltin: c.notBuiltin,
    /** Why the metadata line could not be read; goes inside the parentheses of `malformedMetadata`. */
    metadataReason: c.metadataReason satisfies Record<MetadataFailureReason, string>,
  };
}

const BY_LOCALE = mapLocales(build);

export type SkillErrorText = ReturnType<typeof build>;

export const skillErrorText = (locale: Locale): SkillErrorText => BY_LOCALE[locale];

function describeMetadataReason(reason: MetadataFailureReason, text: SkillErrorText): string {
  return text.metadataReason[reason];
}

/** The user-readable sentence for a skill draft failure. */
export function describeSkillError(error: SkillApproveError, locale: Locale): string {
  const text = skillErrorText(locale);
  switch (error.kind) {
    case "invalid_name":
      return text.invalidName;
    case "not_found":
      return text.notFound;
    case "parse_failed":
      return text.parseFailed;
    case "malformed_metadata":
      return text.malformedMetadata(describeMetadataReason(error.reason, text));
    case "injection":
      return text.injection(error.signatureIds.join(", "));
    case "io":
      return text.io(error.message);
    case "approval_record_newer":
      return text.approvalRecordNewer;
    case "not_builtin":
      return text.notBuiltin;
  }
}
