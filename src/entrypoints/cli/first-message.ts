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

export interface DraftRequestText {
  /** The request went out: the agent is drafting the project settings. */
  readonly drafting: string;
  /** It did not: no draft is coming, and how to ask for one. */
  readonly draftNotRequested: string;
}

export interface DraftRequestDeps {
  /** Sends the first-run message; returns whether it went out. */
  readonly send: () => boolean;
  readonly show: (notice: string) => void;
  readonly text: DraftRequestText;
}

/**
 * Asks for a new project's settings draft and shows one line for what happened. The line follows the send: "drafting"
 * shown first would stay on the screen, untrue, when the message could not go out (T-2424). `/project new` and
 * the window opened on a just-created project share this rule. It is not sent again after a reconnect: a request
 * whose answer was lost may have started a run already. Returns whether the message went out.
 */
export function requestDraft(deps: DraftRequestDeps): boolean {
  const sent = deps.send();
  deps.show(sent ? deps.text.drafting : deps.text.draftNotRequested);
  return sent;
}

export interface FirstMessageDeps {
  readonly env: Record<string, string | undefined>;
  readonly show: (notice: string) => void;
  /** Returns whether the message went out. */
  readonly send: (message: string) => boolean;
  readonly text: DraftRequestText;
}

/** Sends the handed-over first message, if any, and clears it, sent or not. Returns whether one was sent. */
export function sendFirstMessage(deps: FirstMessageDeps): boolean {
  const message = deps.env[FIRST_MESSAGE_ENV];
  delete deps.env[FIRST_MESSAGE_ENV];
  if (message === undefined || message.trim() === "") return false;
  return requestDraft({ send: () => deps.send(message), show: deps.show, text: deps.text });
}
