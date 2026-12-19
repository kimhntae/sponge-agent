/**
 * contracts/channels/message-tool-input.ts
 *
 * Input contract of the message tools (`telegram_react`·`telegram_edit_message`·`telegram_delete_message`) —
 * schema and validation. The operations' own contract lives in `message-ops.ts`.
 *
 * Schema objects reach the model as the tool's `inputSchema`, so each `description` is text it reads.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

/**
 * Telegram `setMessageReaction` accepts a fixed set of emoji — any other value gets a 400.
 * Narrowing the schema means **the model cannot get it wrong in the first place**, and the tool
 * description needs no separate list.
 */
const REACTION_EMOJIS = [
  "👍", "👎", "❤", "🔥", "🎉", "🙏", "👌", "😁", "🤔", "😢", "🤯", "👏", "🤝", "✍", "🕊",
] as const;

export const ReactInputSchema = Type.Object(
  {
    emoji: Type.Union(
      REACTION_EMOJIS.map((e) => Type.Literal(e)),
      { description: MODEL_COPY.fields.telegram_react.emoji },
    ),
  },
  { additionalProperties: false },
);

export const parseReactInput = parserFor(ReactInputSchema);

export const EditInputSchema = Type.Object(
  {
    text: Type.String({
      minLength: 1,
      description: MODEL_COPY.fields.telegram_edit_message.text,
    }),
  },
  { additionalProperties: false },
);

export const parseEditInput = parserFor(EditInputSchema);

/** Input for `telegram_delete_message`: none. The target is always this turn's own message. */
export const DeleteInputSchema = Type.Object({}, { additionalProperties: false });
