/**
 * adapters/channels/telegram/remove-buttons.ts
 *
 * Removing the inline keyboard under a message once its choice has been made — the one way every question in
 * this folder closes its buttons. The choice already counted, so a failed edit only leaves stale buttons: it is
 * logged and never thrown. The log event is the caller's, so each question keeps its own observability key.
 */
import type { Api } from "grammy";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { errorMessage } from "../../../contracts/errors.js";

export async function removeButtons(
  api: Pick<Api, "editMessageReplyMarkup">,
  chatId: number,
  messageId: number,
  logger: StructuredLogger | undefined,
  event: string,
): Promise<void> {
  // Without a `reply_markup` the keyboard is removed.
  await api.editMessageReplyMarkup(chatId, messageId).catch((err: unknown) => {
    logger?.warn(event, {
      chatId,
      error: errorMessage(err),
    });
  });
}
