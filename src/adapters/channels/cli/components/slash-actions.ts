/**
 * Slash command result → action dispatch table.
 *
 * `SlashHandleResult` is a discriminated union, and commands keep growing.
 * If `ReplApp.handleSubmit` branched on it with an if-chain, every new command would
 * require opening that function (OCP violation — philosophy §4.1: "add a feature by
 * registering and implementing it, and avoid modifying the existing orchestration").
 *
 * Keeping this as an **exhaustive map** keyed by `kind` means:
 * - Adding a new `kind` to the union makes this map fail to compile — a missing handler
 *   surfaces as a build failure, not as a silent runtime no-op.
 * - Each action is an independent function, separate from ReplApp's render flow, so it can be unit tested.
 *
 * Handlers do not use React hooks — everything they need is received through `SlashActionContext`.
 */
import { shownLine, type Outgoing } from "../outgoing.js";
import type { Dispatch } from "react";
import type { SlashHandleResult } from "../slash-handler.js";
import type { ReplAction, ReplState } from "./repl-reducer.js";
import type { CliText } from "../cli-text.js";
import { sendQueued, type SendMessageFn } from "./queued-send.js";

/**
 * Everything a handler may use. ReplApp builds it on every render and passes it in.
 *
 * Why `state` is passed whole: `/session` reads the sessionKey, and submit reads the run state
 * and the prompt mode. Listing fields individually makes the context grow with every new command,
 * which reproduces the same OCP problem here.
 */
export type SlashActionContext = {
  state: ReplState;
  text: CliText["repl"];
  dispatch: Dispatch<ReplAction>;
  /** Clears the screen and scrollback and remounts `<Static>` (the two always go together). */
  resetScreen: () => void;
  /** Cancel path shared by `/abort` and ESC (while running). */
  runAbort: () => void;
  /** onExit + Ink exit. */
  exitApp: () => void;
  fetchModels: () => void;
  sendMessage: SendMessageFn;
  /** Puts the attached pictures with the words of a message to the agent (T-2395). */
  compose?: (message: string) => Outgoing;
  /**
   * The submitted message or `/skills new` was not sent (no connection yet, or it dropped): the input box keeps it,
   * so the user only presses Enter again. Nothing sends it later by itself — an old line must not go out long after it was typed.
   */
  keepInput: () => void;
  shellCommand: (cmd: string) => void;
  compact?: (() => void) | undefined;
  /**
   * `/clear` — gateway `sessions.reset` round trip. Clearing the screen alone leaves the gateway transcript
   * intact, so the previous conversation leaks into the next turn (the original bug).
   * This channel is that boundary.
   */
  resetSession?: (() => void) | undefined;
  /**
   * `/resume` — lists the conversations closed with `/clear` and opens the picker (T-021). Called only
   * after the refusal checks here pass; the round trips and the screen restore belong to the CLI entry.
   */
  resumeCommand?: (() => void) | undefined;
  projectCommand?: ((args: string) => void) | undefined;
  /** `onNotSent` runs synchronously when `/skills new` could not be sent. */
  skillCommand?: ((args: string, onNotSent?: () => void) => void) | undefined;
  /** `/usage` — after the gateway round trips, opens the full-screen overlay (measured usage + estimated context). */
  usageCommand?: (() => void) | undefined;
  /** `/context` — session-scoped temporary key-value store. */
  contextCommand?: ((args: string) => void) | undefined;
  /** `/grants` — looks up and revokes approvals for paths outside the project (spec PM-13). */
  grantsCommand?: ((args: string) => void) | undefined;
  /** `/bypass` — toggles the ask-before-outside-access setting (spec PM-14). */
  bypassCommand?: ((args: string) => void) | undefined;
  /** `/structure` — the weekly structure proposal: show, apply, reject, undo (spec WM-04). */
  structureCommand?: ((args: string) => void) | undefined;
  /** `/browser login <url>|clear|history` — the user's own login window, erasing the login state, and the visit log (spec PM-27, T-1501). */
  browserCommand?: ((args: string) => void) | undefined;
};

type ActionFor<K extends SlashHandleResult["kind"]> = (
  result: Extract<SlashHandleResult, { kind: K }>,
  ctx: SlashActionContext,
) => void;

/**
 * Actions by `kind`. **Every member of the union must exist as a key** — since this is a mapped type,
 * compilation fails if even one is missing.
 */
export const SLASH_ACTIONS: { [K in SlashHandleResult["kind"]]: ActionFor<K> } = {
  exit: (_r, ctx) => {
    ctx.exitApp();
  },

  /**
   * Resets all three together: the screen, React state, and the gateway session. If any one of the three is
   * skipped, the state becomes "cleared but not really cleared" — the gateway call used to be missing.
   */
  clear: (_r, ctx) => {
    ctx.resetScreen();
    ctx.dispatch({ type: "CONVERSATION_CHANGED", why: "clear", entries: [] });
    ctx.resetSession?.();
  },

  /**
   * Refused before any request while a run or a compaction is in flight: going back would cut a run
   * off its conversation, and a compaction answer would land on the wrong one. The gateway refuses a
   * busy session too; this check only spares the round trip and names the reason. Unlike `/clear`, the
   * screen is not touched here: it changes only after the gateway confirms the switch.
   */
  resume: (_r, ctx) => {
    if (ctx.state.isRunning) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.resumeBlockedRunning });
      return;
    }
    if (ctx.state.isCompacting || ctx.state.compactPending) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.resumeBlockedCompacting });
      return;
    }
    if (!ctx.resumeCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.resume });
      return;
    }
    ctx.resumeCommand();
  },

  output: (r, ctx) => {
    ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: r.text });
  },

  // Nothing is sent or held: the corrected line waits in the input box for the user's Enter.
  typo: (r, ctx) => {
    ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: r.text });
    ctx.dispatch({ type: "INPUT_PREFILL", text: r.input });
  },

  "open-model-picker": (_r, ctx) => {
    ctx.fetchModels();
  },

  project: (r, ctx) => {
    ctx.projectCommand?.(r.args);
  },

  skill: (r, ctx) => {
    ctx.skillCommand?.(r.args, ctx.keepInput);
  },

  abort: (_r, ctx) => {
    ctx.runAbort();
  },

  // Do not compact immediately while running — cutting the context of an in-progress run would change
  // that run's result. Defer until it completes and notify the user.
  compact: (_r, ctx) => {
    if (ctx.state.isRunning) {
      ctx.dispatch({ type: "COMPACT_PENDING" });
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.compactAfterRun });
      return;
    }
    ctx.dispatch({ type: "COMPACT_START" });
    ctx.compact?.();
  },

  usage: (_r, ctx) => {
    if (!ctx.usageCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.usage });
      return;
    }
    ctx.usageCommand();
  },

  context: (r, ctx) => {
    if (!ctx.contextCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.context });
      return;
    }
    ctx.contextCommand(r.args);
  },

  grants: (r, ctx) => {
    if (!ctx.grantsCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.grants });
      return;
    }
    ctx.grantsCommand(r.args);
  },

  bypass: (r, ctx) => {
    if (!ctx.bypassCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.bypass });
      return;
    }
    ctx.bypassCommand(r.args);
  },

  structure: (r, ctx) => {
    if (!ctx.structureCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.structure });
      return;
    }
    ctx.structureCommand(r.args);
  },

  browser: (r, ctx) => {
    if (!ctx.browserCommand) {
      ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: ctx.text.unavailable.browser });
      return;
    }
    ctx.browserCommand(r.args);
  },

  "session-info": (_r, ctx) => {
    // `||` on purpose: an empty string (screen shown before the session is chosen) counts as unset.
    const key = ctx.state.sessionKey || ctx.text.sessionKeyUnresolved;
    ctx.dispatch({ type: "ADD_SYSTEM_ENTRY", text: `sessionKey: ${key}` });
  },

  submit: (r, ctx) => {
    const message = r.message;
    // `!` prefix — sends to the local shell without going through the agent.
    if (message.startsWith("!")) {
      const cmd = message.slice(1).trim();
      ctx.dispatch({ type: "ADD_USER_ENTRY", text: `!${cmd}` });
      ctx.shellCommand(cmd);
      return;
    }

    // Attached pictures go with a message to the agent, never with a command (the `!` above included).
    const outgoing = ctx.compose?.(message) ?? message;
    if (typeof outgoing === "string" && !message.trim()) return;

    // Hold input while compacting or while held messages remain. Input sent before compaction ends would
    // be baked into the summary as "not yet run". Holding even while held messages remain keeps ordering.
    // Placed before the running branch: no run exists during compaction, but holding wins if both apply.
    if (ctx.state.isCompacting || ctx.state.heldMessages.length > 0) {
      ctx.dispatch({ type: "HOLD_MESSAGE", text: outgoing });
      return;
    }

    // Running: queue mode — a sent message shows a pending marker instead of a user entry until its run starts.
    if (ctx.state.isRunning) {
      sendQueued(outgoing, { sendMessage: ctx.sendMessage, dispatch: ctx.dispatch, pickedModel: ctx.state.pickedModel }, ctx.keepInput);
      return;
    }

    ctx.dispatch({ type: "ADD_USER_ENTRY", text: shownLine(outgoing) });
    ctx.sendMessage(outgoing, ctx.state.pickedModel, () => {
      ctx.dispatch({ type: "USER_ENTRY_NOT_SENT", text: shownLine(outgoing) });
      ctx.keepInput();
    });
  },
};

/** Sends one result to its action. Narrowing the union happens here, once. */
export function runSlashAction(result: SlashHandleResult, ctx: SlashActionContext): void {
  const action = SLASH_ACTIONS[result.kind] as ActionFor<SlashHandleResult["kind"]>;
  action(result, ctx);
}
