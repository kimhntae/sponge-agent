/**
 * The first message a `sponge chat` window sends once its screen is up. `sponge chat` hands it to the
 * CLI child through one env var: the "proper" first-project path creates the project before the chat
 * exists, so the project's first-run message (see `core/projects/kickoff.ts`) cannot go out the way
 * `/project new` sends it. The value is taken once — read, then removed — so a child of the CLI never
 * sends it again.
 */
export const FIRST_MESSAGE_ENV = "SPONGE_CHAT_FIRST_MESSAGE";

export interface ChildEnvDeps {
  readonly env: Record<string, string | undefined>;
  /** The project the "proper" path created here, or null when nothing was created. */
  readonly project: string | null;
  /** Renders the project's first-run message; may throw. */
  readonly render: (project: string) => string;
  readonly warn: (line: string) => void;
}

/**
 * The env the CLI child starts with: `env` plus the first message when a project was just created. A render
 * failure is one warning and the plain env — the chat still opens, with an empty input.
 */
export function withFirstMessage(deps: ChildEnvDeps): Record<string, string | undefined> {
  if (deps.project === null) return deps.env;
  try {
    return { ...deps.env, [FIRST_MESSAGE_ENV]: deps.render(deps.project) };
  } catch (err) {
    deps.warn(`[sponge] ${err instanceof Error ? err.message : String(err)}\n`);
    return deps.env;
  }
}

export interface FirstMessageDeps {
  readonly env: Record<string, string | undefined>;
  /** The one-line "drafting" notice shown before the message goes out. */
  readonly show: (notice: string) => void;
  readonly send: (message: string) => void;
  readonly drafting: string;
}

/** Sends the handed-over first message, if any, and clears it. Returns whether one was sent. */
export function sendFirstMessage(deps: FirstMessageDeps): boolean {
  const message = deps.env[FIRST_MESSAGE_ENV];
  delete deps.env[FIRST_MESSAGE_ENV];
  if (message === undefined || message.trim() === "") return false;
  deps.show(deps.drafting);
  deps.send(message);
  return true;
}
