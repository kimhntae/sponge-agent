/**
 * adapters/channels/telegram/link-preview.ts
 *
 * Link previews are off on every text the bot sends or edits (T-2018). To build a preview card Telegram opens the
 * address in the message before anyone taps it, so a page that tricks the model into writing private data into an
 * address would receive it the moment the reply goes out. The link itself stays tappable, and the text, formatting
 * and buttons are untouched.
 *
 * It is applied to the requests, not at the call sites: `create-bot.ts` installs `withoutLinkPreview` on the bot it
 * makes, and it is the only place that makes one. A new send or edit is therefore covered without anyone remembering
 * to ask for it. An edit needs it as much as a send does: an edit without the option turns previews back on. It wins
 * over an option the caller passed, since nothing here wants a preview.
 *
 * A picture's or document's caption has no such option: Telegram builds cards for text messages only.
 */
import type { RawApi, Transformer } from "grammy";

/** The option that turns previews off. The approval windows and command replies also pass it themselves. */
export const NO_LINK_PREVIEW = { link_preview_options: { is_disabled: true } } as const;

/** Every Bot API method that takes the option, read from grammY's types. */
export type LinkPreviewMethod = {
  [M in keyof RawApi]: "link_preview_options" extends keyof Parameters<RawApi[M]>[0] ? M : never;
}[keyof RawApi];

/** Checked both ways: a method a grammY upgrade adds (or drops) fails the type check here. */
const LINK_PREVIEW_METHODS: ReadonlySet<string> = new Set(
  Object.keys({ sendMessage: true, editMessageText: true, editEphemeralMessageText: true } satisfies Record<LinkPreviewMethod, true>),
);

/** Turns the preview off on every request that could carry one; any other request passes unchanged. */
export const withoutLinkPreview: Transformer = (prev, method, payload, signal) =>
  prev(method, LINK_PREVIEW_METHODS.has(method) ? { ...payload, ...NO_LINK_PREVIEW } : payload, signal);
