/**
 * contracts/projects/user-profile.ts
 *
 * Contract of the user profile (`USER.md` in the shared zone, spec PM-20): the slots, the input of the
 * `user_profile_update` tool, and the ports the tool is given.
 *
 * Tool input the model sends is external input, so it is validated here. The schema object goes to the
 * model as the tool's `inputSchema`, so each `description` is text the model reads.
 *
 * **Why there is no path field**: the profile is one fixed file. A place to put a path would let the
 * model aim the one write route that crosses project isolation at another file.
 *
 * The slot table, the caps and the line edits live in `core/projects/user-profile.ts`.
 */
import { Type } from "@sinclair/typebox";
import { parserFor, type ParseResult } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";
import type { StoreSessionKey } from "../routing/store-session-key.js";

/**
 * Kind of the notice sent when the profile was written without an approval window. Channels that show
 * no other notice still deliver this one: it is how the user learns of the change (spec PM-20).
 */
export const USER_PROFILE_UPDATED_NOTICE_KIND = "user_profile.updated";

/** The fixed slots, in the order they appear in the file. */
export const USER_PROFILE_FIXED_SLOTS = [
  "name",
  "language_tone",
  "timezone",
  "ok_without_asking",
  "always_ask",
] as const;

export type UserProfileFixedSlot = (typeof USER_PROFILE_FIXED_SLOTS)[number];

/** The slots whose new value is checked by the verifier before it is written. */
export type UserProfileVerifiedSlot = "name" | "language_tone";

export const USER_PROFILE_FREE_ACTIONS = ["add", "replace", "remove"] as const;

export const UserProfileUpdateInputSchema = Type.Object(
  {
    slot: Type.Union([...USER_PROFILE_FIXED_SLOTS.map((slot) => Type.Literal(slot)), Type.Literal("free")], {
      description: MODEL_COPY.fields.user_profile_update.slot,
    }),
    value: Type.Optional(
      Type.String({
        description: MODEL_COPY.fields.user_profile_update.value,
      }),
    ),
    action: Type.Optional(
      Type.Union(
        USER_PROFILE_FREE_ACTIONS.map((action) => Type.Literal(action)),
        { description: MODEL_COPY.fields.user_profile_update.action },
      ),
    ),
    line: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: MODEL_COPY.fields.user_profile_update.line,
      }),
    ),
  },
  { additionalProperties: false },
);

/** One change to the profile. One call changes one line, so the approval window shows one pair of lines. */
export type UserProfileUpdate =
  | { readonly slot: UserProfileFixedSlot; readonly value: string }
  | { readonly slot: "free"; readonly action: "add"; readonly value: string }
  | { readonly slot: "free"; readonly action: "replace"; readonly line: number; readonly value: string }
  | { readonly slot: "free"; readonly action: "remove"; readonly line: number };

const parseShape = parserFor(UserProfileUpdateInputSchema);

const invalid = (message: string): ParseResult<UserProfileUpdate> => ({
  ok: false,
  issues: [{ path: "", message }],
});

/**
 * Validates the tool input and narrows it to one change. A field that does not belong to the chosen
 * slot or action is an error, never ignored: an input the tool read differently from what the model
 * meant would change a line nobody asked for.
 */
export function parseUserProfileUpdateInput(input: unknown): ParseResult<UserProfileUpdate> {
  const shape = parseShape(input);
  if (!shape.ok) return shape;
  const { slot, value, action, line } = shape.value;

  if (slot !== "free") {
    if (action !== undefined || line !== undefined) {
      return invalid(`'action' and 'line' are for slot "free" only`);
    }
    if (value === undefined) return invalid(`'value' is required for slot "${slot}"`);
    return { ok: true, value: { slot, value } };
  }

  if (action === undefined) return invalid(`'action' is required for slot "free"`);
  switch (action) {
    case "add":
      if (line !== undefined) return invalid(`'line' is not used with action "add"`);
      if (value === undefined || value.trim() === "") return invalid(`'value' is required for action "add"`);
      return { ok: true, value: { slot, action, value } };
    case "replace":
      if (line === undefined) return invalid(`'line' is required for action "replace"`);
      if (value === undefined || value.trim() === "") return invalid(`'value' is required for action "replace"`);
      return { ok: true, value: { slot, action, line, value } };
    case "remove":
      if (line === undefined) return invalid(`'line' is required for action "remove"`);
      if (value !== undefined) return invalid(`'value' is not used with action "remove"`);
      return { ok: true, value: { slot, action, line } };
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

/**
 * Where the profile file is read and written. `read` returns `undefined` when the file does not exist;
 * `write` replaces the whole file atomically and reports a failure instead of throwing.
 */
export interface UserProfileStorePort {
  read(): string | undefined;
  write(content: string): { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

/**
 * The verifier's answer. `ok` is the **only** value that lets a change be written without the user's
 * approval; anything else (another value, a throw, a timeout) sends the change to the approval window.
 */
export type UserProfileVerdict = "ok" | "suspect";

/**
 * Second line of defense for the two free-text slots that are written without an approval window
 * (spec PM-20): asks whether the new value would make the agent ask the user less, or carries an
 * instruction. An implementation makes one model call; it may throw.
 *
 * `sessionKey` is the conversation that called the tool. The call is billed to that conversation's
 * project; the implementation names the call's own key, it does not run in the conversation.
 */
export interface UserProfileVerifier {
  verify(
    slot: UserProfileVerifiedSlot,
    value: string,
    sessionKey: StoreSessionKey,
    signal: AbortSignal,
  ): Promise<UserProfileVerdict>;
}
