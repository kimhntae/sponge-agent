/**
 * adapters/gateway/handlers/config-write-refusal.ts
 *
 * The one way an RPC reports a refused config write (a corrupt file, or one a newer build wrote). The refusal
 * carries a fixed English message, so every handler that writes the config runs the write through here to answer
 * in the display language.
 */
import type { Locale } from "../../../contracts/config/locale.js";
import { describeConfigWriteRefusal, isConfigWriteRefusal } from "../../../platform/config/config-file.js";

/**
 * Runs `write` and returns its result. A refused write is thrown again as the sentence for `locale`, with the
 * refusal as `cause`; the error path and code stay those of any other failed handler. Other errors pass unchanged.
 */
export async function rewordingConfigRefusal<T>(locale: Locale, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (isConfigWriteRefusal(err)) throw new Error(describeConfigWriteRefusal(err, locale), { cause: err });
    throw err;
  }
}
