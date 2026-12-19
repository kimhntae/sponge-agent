/**
 * Whether this `sponge chat` window is the first chat on this machine — no project existed when `sponge chat`
 * started — handed to the CLI child in one env var so the start banner's character greets (T-2097).
 *
 * Like the first message (`first-message.ts`), the value is taken once — read, then removed — so a process the
 * CLI starts (a `!command`) never sees it.
 */
export const FIRST_CHAT_ENV = "SPONGE_CHAT_FIRST_CHAT";

/** `env` plus the mark, or `env` itself when this is not the first chat. */
export function withFirstChat(
  env: Record<string, string | undefined>,
  firstChat: boolean,
): Record<string, string | undefined> {
  return firstChat ? { ...env, [FIRST_CHAT_ENV]: "1" } : env;
}

/** The handed-over mark, removed from `env`. Any value other than `1` is not the first chat. */
export function takeFirstChat(env: Record<string, string | undefined>): boolean {
  const raw = env[FIRST_CHAT_ENV];
  delete env[FIRST_CHAT_ENV];
  return raw === "1";
}
