/**
 * core/agents/identity.ts
 *
 * Derives the agent identity — **pure functions only**. The only place that reads files is
 * `platform/config/agent-profiles.ts`. This module only knows how to turn a loaded profile
 * into the values shown on screen.
 *
 * Previously, a config class under `platform/config/` (since removed) **held file reading
 * and derivation** and kept a snapshot loaded once at gateway boot for the entire process lifetime.
 * Because the `agents.*` CRUD read and wrote the same file separately, a newly created agent's
 * identity appeared only as a fallback until restart. Separating derivation from IO leaves
 * that cache with no place to live.
 */

export type ResolvedAgentIdentity = {
  agentId: string;
  name: string;
  avatar: string;
  emoji?: string;
};

/**
 * Normalizes the avatar value: URLs, data URIs, emoji, and short strings pass through unchanged.
 * An empty or whitespace-only value becomes `"A"`.
 */
export function normalizeAvatarValue(avatar: string | undefined): string {
  if (!avatar || avatar.trim() === "") return "A";
  return avatar.trim();
}

/**
 * Builds the identity shown on screen from a profile.
 *
 * `profile` being `undefined` means **that agent has no profile at all**. Callers pass the latest
 * file on every call, so "not read yet" can never reach here. Losing that distinction is why
 * this function was separated from IO.
 *
 * It accepts a structural type rather than `AgentProfile`, since only the `identity` field is needed,
 * so `core` has no reason to pull in the whole contract.
 */
export function resolveAgentIdentity(
  profile: { identity?: { name?: string; avatar?: string; emoji?: string } } | undefined,
  agentId: string,
): ResolvedAgentIdentity {
  const identity = profile?.identity ?? {};
  return {
    agentId,
    name: identity.name ?? agentId,
    avatar: normalizeAvatarValue(identity.avatar),
    ...(identity.emoji !== undefined ? { emoji: identity.emoji } : {}),
  };
}
