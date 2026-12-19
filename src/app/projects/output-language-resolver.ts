/**
 * app/projects/output-language-resolver.ts
 *
 * Decides the language of what a model writes for the user, for each caller: the owner's maintenance work
 * (distillation, the daily summary, the structure review — `forOwner`) and the compaction of one session
 * (`forSession`). The rule itself is `outputLanguage()` in `core/projects/output-language.ts`; this file only
 * reads the profile and decides whether it may.
 *
 * A session reads the profile only when `personalReadAllowed` says so — the same rule that decides whether the
 * profile is loaded into that session's context (spec PM-25). A scheduled run, a third-party session and a
 * session whose trust is not known get the display language, and the profile file is not even read for them,
 * so its value cannot reach a summary the owner never sees typed. The profile is read on every call: the user
 * changes it during a conversation, without a restart.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../contracts/projects/context.js";
import type { UserProfileStorePort } from "../../contracts/projects/user-profile.js";
import { outputLanguage } from "../../core/projects/output-language.js";
import { personalReadAllowed } from "../../core/projects/personal-layer.js";
import { userProfileLanguageTone } from "../../core/projects/user-profile.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

export type OutputLanguageResolver = {
  /** For the owner's maintenance work, which already reads the owner's memory. */
  forOwner(): string;
  /** For the compaction of one session. */
  forSession(sessionKey: string): string;
};

export function createOutputLanguageResolver(deps: {
  readonly locale: Locale;
  /** `undefined` when there is no profile store; then the display language is used. */
  readonly profile: Pick<UserProfileStorePort, "read"> | undefined;
  /** The trust the session ran with; `undefined` when unknown, which counts as the narrowest. */
  readonly getSessionTrust: (sessionKey: string) => SessionTrust | undefined;
  readonly logger: StructuredLogger;
}): OutputLanguageResolver {
  const readPreference = (): string | undefined => {
    if (!deps.profile) return undefined;
    try {
      const content = deps.profile.read();
      return content === undefined ? undefined : userProfileLanguageTone(content);
    } catch (error) {
      deps.logger.warn("output_language.user_profile_unreadable", { error: String(error) });
      return undefined;
    }
  };
  const display = (): string => outputLanguage({ preference: undefined, locale: deps.locale }).text;
  const fromProfile = (): string => outputLanguage({ preference: readPreference(), locale: deps.locale }).text;

  return {
    forOwner: fromProfile,
    forSession: (sessionKey) =>
      personalReadAllowed(deps.getSessionTrust(sessionKey) ?? NARROWEST_TRUST) ? fromProfile() : display(),
  };
}
