/**
 * app/agent/runtime-text.ts
 *
 * What the runtime tells the user directly: why `/compact` did nothing, that a run moved on to
 * the next model, that another model answers in place of the one meant and when that one is back, that the network could not be reached, that a key or login was refused, that an answer was
 * stopped for holding text shaped like a key, that an answer was cut off, and that the user's pictures or PDF did not
 * reach the model. Reason codes (`rate_limit` and the like), pattern names and model names are inserted as they
 * are — they are the same values the logs carry, so what the user saw can be found there.
 *
 * The words are in `contracts/copy/<locale>/runtime.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";
import type { CompactionSkipReason } from "../../core/compaction/types.js";
import type { AuthFailure } from "../../core/models/auth-failure.js";
import type { AttemptCutOff } from "../../contracts/execution.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].runtime;
  return {
    nothingToCompact: c.nothingToCompact,
    /** `/compact` where no compactor is wired: an assembly gap, still worded for the user. */
    compactionNotConfigured: c.compactionNotConfigured,
    sessionChangedDuringCompaction: c.sessionChangedDuringCompaction,
    /** The sentence for each `CompactionSkipReason`: why a `/compact` found nothing to cut. */
    compactSkipped: {
      "pruning did not reduce context": c.compactSkippedNoReduction,
    } satisfies Record<CompactionSkipReason, string>,
    /** A summary call that returned nothing — the existing context is kept. */
    compactEmptySummary: c.compactEmptySummary,
    /** A summary call that failed, with the reason code the logs carry — the existing context is kept. */
    compactSummaryFailed: (reason: string): string => fillTemplate(c.compactSummaryFailed, { reason }),
    /** Why a `/compact` answer took as long as a run: it waited behind that run in the conversation's lane. */
    compactWaitedForRun: c.compactWaitedForRun,
    failover: (model: string, reason: string): string => fillTemplate(c.failover, { model, reason }),
    /** Another model answers in place of the one meant (T-2403); `reason` is absent when nothing recorded it. */
    modelSubstituted: (primary: string, model: string, reason: string | undefined): string =>
      reason === undefined
        ? fillTemplate(c.modelSubstitutedNoReason, { primary, model })
        : fillTemplate(c.modelSubstituted, { primary, model, reason }),
    /** The model that was being replaced answers again (T-2403). */
    modelRestored: (model: string): string => fillTemplate(c.modelRestored, { model }),
    /** The run ended because no connection was made: no model name, since the model is not at fault (T-1973). */
    networkUnreachable: c.networkUnreachable,
    /**
     * The provider refused the key or login: whose it is and what to do about it. Shown when the run ended on it
     * (T-2119) and when another model answers because of it (T-2403).
     */
    authRefused: (failure: AuthFailure): string => {
      switch (failure.kind) {
        case "key":
          return fillTemplate(c.authKeyRefused, { provider: failure.provider });
        case "storedKey":
          return fillTemplate(c.authStoredKeyRefused, { provider: failure.provider, secret: failure.secret });
        case "login":
          return fillTemplate(c.authLoginRefused, { provider: failure.provider });
        case "server":
          return fillTemplate(c.authServerRefused, { provider: failure.provider });
        case "unknown":
          return c.authUnknownRefused;
      }
    },
    /** The provider's stored key could not be read, so it was not asked (T-2430). */
    keyUnreadable: (provider: string): string => fillTemplate(c.keyUnreadable, { provider }),
    /** The run ended because the answer held text shaped like a key: the pattern's name, never the text (T-2267). */
    credentialInAnswer: (pattern: string): string => fillTemplate(c.credentialInAnswer, { pattern }),
    /** The user's PDF could not be read back, so the run goes on without it (T-2410). */
    pdfUnreadable: c.pdfUnreadable,
    /** sponge sends no PDF to the provider that answered. */
    pdfUnseen: (model: string): string => fillTemplate(c.pdfUnseen, { model }),
    /** The same, but the model was told how to open the kept file (T-2415). Says only that: whether it did is not known. */
    pdfLeftToTool: (model: string): string => fillTemplate(c.pdfLeftToTool, { model }),
    /** This PDF was not taken; says nothing about what the model can read. */
    pdfNotRead: (model: string): string => fillTemplate(c.pdfNotRead, { model }),
    /** The user's pictures could not be read back, so the run goes on without them (T-2229). */
    picturesUnreadable: c.picturesUnreadable,
    /** The model that answered takes no pictures: it answered the text alone (T-2229). */
    picturesUnseen: (model: string): string => fillTemplate(c.picturesUnseen, { model }),
    /** These pictures did not reach the model that answered; says nothing about what it can take (T-2258). */
    picturesNotDelivered: (model: string): string => fillTemplate(c.picturesNotDelivered, { model }),
    /** Why the answer the user just got is not the whole answer, one sentence per `AttemptCutOff` value. */
    answerCutOff: {
      "output-limit": c.answerCutOffOutputLimit,
      "context-full": c.answerCutOffContextFull,
      "turn-limit": c.answerCutOffTurnLimit,
      refusal: c.answerCutOffRefusal,
      empty: c.answerCutOffEmpty,
      "incomplete-stream": c.answerCutOffIncompleteStream,
    } satisfies Record<AttemptCutOff, string>,
  };
}

const BY_LOCALE = mapLocales(build);

export const runtimeText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];
