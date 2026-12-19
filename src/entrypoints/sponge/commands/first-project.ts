/**
 * The first-project question of `sponge chat`: "light" or "proper". Only an empty answer, `1` and `2` are
 * answers. Anything else (typed-ahead input such as a slash command) is not taken as a choice — a notice is
 * written and the same question is asked again, so input meant for the chat screen never silently picks
 * the project for the user. Reading a line and writing the notice are injected; this file does no IO.
 *
 * Ending the input (Ctrl+C or Ctrl+D) is an answer too: the user stopped. The line reader says so with `null` rather
 * than an error, so the flow ends without creating anything and the caller starts no chat (T-1903).
 */
import { PROJECT_ID_RE } from "../../../contracts/projects/manifest.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { GATEWAY_UNOBSERVABLE } from "./project.js";
import type { ProjectNamesResult } from "../../../contracts/projects/registry.js";

export type FirstProjectChoice = "light" | "proper";

/** What `runFirstProjectChoice` resolves with when the user ended the input at a question. Not a project id. */
export const FIRST_PROJECT_CANCELLED: unique symbol = Symbol("first-project-cancelled");

/**
 * What `runFirstProjectChoice` resolves with when creating the project found the Gateway unobservable (sealed shell)
 * and already said so. The chat that would follow starts the same Gateway and would say it again, so none starts (T-1968).
 */
export const FIRST_PROJECT_BLOCKED: unique symbol = Symbol("first-project-blocked");

export interface FirstProjectChoiceDeps {
  /** Asks the question and resolves with the typed line, or `null` when the input ended before an answer. */
  readonly ask: (question: string) => Promise<string | null>;
  /** Writes the one-line notice for an answer that is not a choice. */
  readonly warn: (notice: string) => void;
  readonly text: {
    readonly firstProjectChoice: string;
    readonly firstProjectInvalid: string;
  };
}

export async function askFirstProjectChoice(deps: FirstProjectChoiceDeps): Promise<FirstProjectChoice | "cancelled"> {
  for (;;) {
    const line = await deps.ask(deps.text.firstProjectChoice);
    if (line === null) return "cancelled";
    const answer = line.trim();
    if (answer === "" || answer === "1") return "light";
    if (answer === "2") return "proper";
    deps.warn(deps.text.firstProjectInvalid);
  }
}

/** A line-reading session opened for the first-project questions; closed once they are answered. */
export interface FirstProjectPrompt {
  /** Resolves with the typed line, or `null` when the input ended (Ctrl+C or Ctrl+D) before an answer. */
  readonly question: (question: string) => Promise<string | null>;
  readonly close: () => void;
}

export interface FirstProjectFlowDeps {
  /** Both stdin and stdout are terminals. Without one, nothing is asked. */
  readonly interactive: boolean;
  /** The registered project names; a failure when the project list cannot be read. */
  readonly projectNames: () => ProjectNamesResult;
  /** The project list file, named by the notice when it cannot be read. */
  readonly registryFile: string;
  /** Opens the prompt. The caller makes stdin hold the process first (it may be left unref'd by the wizard). */
  readonly openPrompt: () => Promise<FirstProjectPrompt>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /**
   * Creates the named project and resolves with its id, or with `undefined` when it failed and already said why
   * (the Gateway-backed creation reports its own multi-line notices), or with `GATEWAY_UNOBSERVABLE` when the pid
   * file may not be read.
   */
  readonly createProject: (name: string) => Promise<string | undefined | typeof GATEWAY_UNOBSERVABLE>;
  readonly text: FirstProjectChoiceDeps["text"] & {
    readonly firstProject: string;
    readonly firstProjectName: string;
    readonly firstProjectBadName: string;
    readonly projectCreated: (id: string) => string;
    /** The notice for a project list that cannot be read, naming the file. */
    readonly firstProjectUnreadable: (path: string) => string;
  };
}

/**
 * D18 first-entry fork of `sponge chat`. With zero projects on a terminal, asks "light" or "proper". A project
 * list that cannot be read asks nothing and says so instead (T-1617).
 * Light (default) creates nothing here: the following `session.init` quick-creates the `daily` project.
 * Proper asks for a name and creates that project at once (its settings are filled in with the agent in the chat
 * that follows); a name that is not a project id is refused and the chat starts light. A failed creation is
 * reported (by `createProject` itself, or here when it throws) and the chat still starts.
 * Resolves with the id of the project this flow created (the chat then sends its first-run message), `null` when
 * nothing was created here, `FIRST_PROJECT_BLOCKED` when the Gateway cannot be observed from this shell (said once, no
 * chat follows), or `FIRST_PROJECT_CANCELLED` when the user ended the input at either question — the
 * prompt is closed, the line is ended (the reader leaves the cursor after the question) and nothing is created.
 */
export async function runFirstProjectChoice(
  deps: FirstProjectFlowDeps,
): Promise<string | null | typeof FIRST_PROJECT_CANCELLED | typeof FIRST_PROJECT_BLOCKED> {
  if (!deps.interactive) return null;
  const names = deps.projectNames();
  // An unreadable list is not "no projects": asking would offer creating one over a file that cannot be read (T-1617).
  if (!names.ok) {
    deps.err(deps.text.firstProjectUnreadable(deps.registryFile));
    return null;
  }
  if (names.value.length > 0) return null;
  const prompt = await deps.openPrompt();
  deps.out(deps.text.firstProject);
  const cancel = (): typeof FIRST_PROJECT_CANCELLED => {
    prompt.close();
    deps.out("\n");
    return FIRST_PROJECT_CANCELLED;
  };
  const choice = await askFirstProjectChoice({ ask: prompt.question, warn: deps.err, text: deps.text });
  if (choice === "cancelled") return cancel();
  let wizardName: string | null = null;
  if (choice === "proper") {
    const line = await prompt.question(deps.text.firstProjectName);
    if (line === null) return cancel();
    const name = line.trim();
    wizardName = PROJECT_ID_RE.test(name) ? name : null;
    if (!wizardName) deps.err(deps.text.firstProjectBadName);
  }
  prompt.close();
  if (!wizardName) return null;
  try {
    const id = await deps.createProject(wizardName);
    if (id === undefined) return null;
    if (typeof id === "symbol") return FIRST_PROJECT_BLOCKED;
    deps.out(deps.text.projectCreated(id));
    return id;
  } catch (err) {
    deps.err(`[sponge] ${errorMessage(err)}\n`);
    return null;
  }
}
