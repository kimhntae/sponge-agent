/**
 * app/agent/runtime-text.ts
 *
 * What the runtime tells the user directly: why `/compact` did nothing, that a run moved on to
 * the next model, that the network could not be reached, that a key or login was refused, that an answer was
 * stopped for holding text shaped like a key, that an answer was cut off, and that the user's pictures did not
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
    /** The run ended because no connection was made: no model name, since the model is not at fault (T-1973). */
    networkUnreachable: c.networkUnreachable,
    /** The run ended because the provider refused the key or login: whose it is and what to do about it (T-2119). */
    authRefused: (failure: AuthFailure): string => {
      switch (failure.kind) {
        case "key":
          return fillTemplate(c.authKeyRefused, { provider: failure.provider });
        case "login":
          return fillTemplate(c.authLoginRefused, { provider: failure.provider });
        case "server":
          return fillTemplate(c.authServerRefused, { provider: failure.provider });
        case "unknown":
          return c.authUnknownRefused;
      }
    },
    /** The run ended because the answer held text shaped like a key: the pattern's name, never the text (T-2267). */
    credentialInAnswer: (pattern: string): string => fillTemplate(c.credentialInAnswer, { pattern }),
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
