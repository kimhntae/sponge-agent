/**
 * contracts/channels/chat-connect-notices.ts
 *
 * The lines `sponge chat` hands to the CLI child for its screen to draw (the connection line and the ⚠ warnings,
 * T-1846). The screen is their one place (T-1849): `sponge chat` does not print them itself, and the child writes
 * them to stderr only when its screen never drew them (it ended before the screen came up, or there is no screen).
 * `printed` marks a line the parent already wrote at the time (the first-project questions): the screen still
 * draws it, but the child's stderr fallback skips it.
 *
 * The value crosses a process boundary (an env var), so the child reads it through this parser. Severity comes
 * from the side that wrote the line — it is not guessed from the text.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor, type SchemaIssue } from "../parse.js";

const ChatConnectNoticeSchema = Type.Object({
  text: Type.String(),
  severity: Type.Union([Type.Literal("info"), Type.Literal("warning")]),
  printed: Type.Optional(Type.Boolean()),
});

const ChatConnectNoticesSchema = Type.Array(ChatConnectNoticeSchema);

export type ChatConnectNotice = Static<typeof ChatConnectNoticeSchema>;

/** Checks an already-decoded value. Never throws: a wrong shape is `ok: false` with its issues. */
export const parseChatConnectNotices = parserFor(ChatConnectNoticesSchema);

export type ChatConnectNoticesRead =
  | { readonly ok: true; readonly value: ChatConnectNotice[] }
  | { readonly ok: false; readonly reason: "not-json" }
  | { readonly ok: false; readonly reason: "bad-shape"; readonly issues: readonly SchemaIssue[] };

/**
 * Reads the handed-over text. Never throws for bad input: text that is not JSON is `not-json`, JSON of another
 * shape is `bad-shape`. Only a `SyntaxError` is read as `not-json` — any other error is a bug and is rethrown.
 */
export function readChatConnectNotices(text: string): ChatConnectNoticesRead {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false, reason: "not-json" };
    throw error;
  }
  const parsed = parseChatConnectNotices(value);
  return parsed.ok ? parsed : { ok: false, reason: "bad-shape", issues: parsed.issues };
}
