/**
 * entrypoints/cli/skill-draft-approval.ts
 *
 * The yes/no a CLI window asks at the end of its own run about each skill draft that run saved (T-1173). The
 * draft notice alone told the user to type `/skills approve <name>`; Telegram puts buttons on the same notice.
 *
 * - **Yes is `/skills approve`**: it calls the same handler the typed command runs, so the approval, its result
 *   line and the approved-skills list (T-1172) are one path, not a second copy.
 * - **What is asked about is what is approved**: the window shows the whole draft SKILL.md (cut to the
 *   terminal by the dialog), each line marked as the draft's and what cannot be seen written out (T-2043), so a
 *   draft cannot add a line of sponge's; the approval sends the name alone. A draft that cannot be read is not asked about — never approve what was not shown.
 * - **No is the default** (and Esc): an agent-written skill is read by the model from the next run on, so an
 *   Enter pressed before reading must not approve it. No leaves the draft and says how to approve it later.
 * - **Never automatic**: nothing approves without an answer, and an answer given after the conversation on
 *   screen changed approves nothing (the draft belongs to the conversation that saved it).
 *
 * Drafts are asked one at a time, in name order, each once. A question the screen did not open (another
 * window held the keys) is shown again at the next run end. A renderer that cannot show the window (non-TTY)
 * asks nothing — the notice already said how to approve.
 */
import type { ProjectPrompt } from "../../adapters/channels/cli/components/repl-reducer.js";
import { errorMessage } from "../../contracts/errors.js";
import { parseSkillShowResponse } from "../../contracts/gateway/command-responses.js";
import { approvalDocument, approvalLine } from "../../core/security/approval-display.js";
import type { CommandText } from "./command-text.js";

type SkillsText = CommandText["skills"];

export type SkillDraftApprovalDeps = {
  /** `skill.show` round trip for the window's body. */
  readonly request: (method: "skill.show", params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** The conversation on screen now. */
  readonly sessionKey: () => string | undefined;
  /** Opens the window. Absent on renderers that cannot draw it. */
  readonly showPrompt?: (prompt: ProjectPrompt) => void;
  /** The `/skills approve <name>` handler — the typed command's own. */
  readonly approve: (name: string) => Promise<void>;
  readonly show: (text: string) => void;
  readonly text: SkillsText;
};

export type SkillDraftApproval = {
  /** This window's run ended having saved these drafts. Also re-opens a question that is still waiting. */
  runEnded(names: readonly string[]): Promise<void>;
  /** The window's answer about `name`. */
  answer(name: string, yes: boolean): Promise<void>;
};

type Queued = { readonly name: string; readonly sessionKey: string };

export function createSkillDraftApproval(deps: SkillDraftApprovalDeps): SkillDraftApproval {
  const queue: Queued[] = [];
  /** The question on screen (or handed to the screen), with what it showed. */
  let asking: { readonly entry: Queued; readonly prompt: ProjectPrompt } | undefined;
  let reading = false;

  /** Opens the window for the head of the queue; drafts that cannot be shown are told and skipped. */
  async function askNext(): Promise<void> {
    // One reader at a time: a run end arriving while a draft is being read must not open a second window.
    if (reading) return;
    reading = true;
    try {
      while (!asking) {
        const entry = queue.shift();
        if (!entry) return;
        const prompt = await promptFor(entry);
        if (!prompt) continue;
        asking = { entry, prompt };
        deps.showPrompt?.(prompt);
      }
    } finally {
      reading = false;
    }
  }

  async function promptFor(entry: Queued): Promise<ProjectPrompt | undefined> {
    try {
      const { tier, content } = parseSkillShowResponse(
        await deps.request("skill.show", { sessionKey: entry.sessionKey, name: entry.name }),
      );
      // Approved or deleted meanwhile: there is no draft left to ask about.
      if (tier !== "pending") return undefined;
      return {
        kind: "skill-draft",
        name: entry.name,
        question: {
          title: deps.text.draftAskTitle(approvalLine(entry.name)),
          lines: approvalDocument(content),
          yes: deps.text.draftAskYes,
          no: deps.text.draftAskNo,
          defaultAnswer: false,
        },
      };
    } catch (error) {
      deps.show(deps.text.failed(errorMessage(error)));
      return undefined;
    }
  }

  return {
    async runEnded(names) {
      if (!deps.showPrompt) return;
      const sessionKey = deps.sessionKey();
      if (sessionKey) {
        for (const name of [...names].sort()) {
          const known = asking?.entry.name === name || queue.some((entry) => entry.name === name);
          if (!known) queue.push({ name, sessionKey });
        }
        queue.sort((a, b) => a.name.localeCompare(b.name));
      }
      // A question already handed over may have been dropped by the screen (another window held the keys).
      if (asking) deps.showPrompt(asking.prompt);
      await askNext();
    },

    async answer(name, yes) {
      if (!asking || asking.entry.name !== name) return;
      const { entry } = asking;
      asking = undefined;
      if (!yes) deps.show(deps.text.draftKept(name));
      else if (deps.sessionKey() !== entry.sessionKey) deps.show(deps.text.draftSessionChanged(name));
      else await deps.approve(name);
      await askNext();
    },
  };
}
