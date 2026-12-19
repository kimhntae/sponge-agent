/**
 * contracts/agents/profile.ts
 *
 * Agent profile — the target handled by the management surface (`agents.*` RPC).
 *
 * **An extension of the existing `agents.list[]` entries, not a new concept.** The array in
 * `~/.sponge/config/sponge.config.json` is already the single source of agent identity, read by
 * `agent.identity.get`, so a separate registry would split the concept across two files, with writers
 * and readers diverging (a pattern that has recurred in this repo). `identity` is kept as is, and the new
 * fields are added beside it.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const AgentIdentitySchema = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1 })),
    avatar: Type.Optional(Type.String()),
    emoji: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const AgentProfileSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    identity: Type.Optional(AgentIdentitySchema),
  },
  { additionalProperties: false },
);
export type AgentProfile = Static<typeof AgentProfileSchema>;
export const parseAgentProfile = parserFor(AgentProfileSchema);

/** Create/update input. `id` is taken separately as a path parameter, so it is not in the body. */
export const AgentProfileInputSchema = Type.Object(
  {
    identity: Type.Optional(AgentIdentitySchema),
  },
  { additionalProperties: false },
);
export type AgentProfileInput = Static<typeof AgentProfileInputSchema>;
