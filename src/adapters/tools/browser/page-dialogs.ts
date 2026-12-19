/**
 * adapters/tools/browser/page-dialogs.ts
 *
 * The JavaScript dialogs (`alert`, `confirm`, `prompt`, the "leave this page?" of `beforeunload`) of one window (T-1990).
 * While one is open the page's script stands still and every command to the page waits: without this, a press, a read or
 * a screenshot failed after 10–30 s with no reason, and the window stayed frozen (measured, Chrome 158).
 *
 * - **Always Cancel** (spec PM-29). OK can be an act that stays on the site ("really delete?"), so nothing here ever
 *   accepts one, in either window. `beforeunload` is answered with staying: what is unsaved on the page is not lost
 *   silently, and the agent can still leave by closing the window, which asks nothing (measured).
 * - **Only while a tool works in the window** (`during`): the ones that open meanwhile, and one already open when it
 *   starts. At any other time, the wait for an approval included, a dialog is left alone — the window is on the user's
 *   screen and they may have pressed something themselves (a CAPTCHA is handed to them there). The login window
 *   (`/browser login`) is never worked in by a tool, so its dialogs are always the user's.
 * - **What it said is kept until a result tells it** (`take`): the text is the site's, so it is cut here and the caller
 *   gives it as page text. It is never logged.
 * - **One that could not be closed** within `CANCEL_TIMEOUT_MS` is reported (`stuck`) and tried again by the next `during`.
 *
 * A press sent while a dialog is open is answered at once but never reaches the page (measured). So a dialog opening
 * between the last check before a press and the press itself loses that press; it does not land on something else.
 */
import { parseDialogOpening, type DialogOpening } from "../../../contracts/browser/cdp-results.js";
import { errorMessage } from "../../../contracts/errors.js";
import { CdpError, type CdpEvent } from "../../../platform/browser/cdp.js";
import type { BrowserTab } from "../../../platform/browser/fleet.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

/** How much of a dialog's message is kept, in characters. */
export const DIALOG_MESSAGE_CHARS = 300;
/** How many dialogs are kept with their text between two results; the rest are only counted. */
export const DIALOGS_TOLD = 5;
/** How long Chrome may take to close a dialog before it counts as stuck. */
export const CANCEL_TIMEOUT_MS = 5_000;

/** A dialog that was closed with Cancel: its kind, the address that opened it (a frame's own), and its cut message. */
export type ClosedDialog = DialogOpening;

/** The closed dialogs no result has told yet: the first ones with their text, and how many more there were. */
export type UntoldDialogs = { readonly dialogs: readonly ClosedDialog[]; readonly more: number };

/** An open dialog; `facts` is absent when Chrome's event could not be read — it is closed all the same. */
type OpenDialog = { readonly facts: ClosedDialog | undefined };

export class PageDialogs {
  private open: OpenDialog | undefined;
  private working = false;
  private closing: Promise<void> = Promise.resolve();
  private dialogs: ClosedDialog[] = [];
  private more = 0;
  private failed = false;

  constructor(
    private readonly tab: Pick<BrowserTab, "projectId" | "send">,
    private readonly logger?: StructuredLogger,
  ) {}

  /** Takes the window's dialog events; every other event is ignored. */
  onEvent(event: CdpEvent): void {
    if (event.method === "Page.javascriptDialogOpening") {
      const opening = parseDialogOpening(event.params);
      this.open = { facts: opening.ok ? { ...opening.value, message: cut(opening.value.message) } : undefined };
      if (this.working) this.cancel(this.open);
    } else if (event.method === "Page.javascriptDialogClosed") {
      this.open = undefined;
      this.failed = false;
    }
  }

  /** Runs a tool's work in the window, with every dialog of that time closed with Cancel. Never changes how `action` ends. */
  async during<T>(action: () => Promise<T>): Promise<T> {
    this.working = true;
    try {
      if (this.open !== undefined) this.cancel(this.open);
      await this.closing;
      return await action();
    } finally {
      // Only the closes under way now: a page that opens one dialog after another must not hold the call.
      await this.closing;
      this.working = false;
    }
  }

  /** The closed dialogs not told yet, cleared as they are read. */
  take(): UntoldDialogs {
    const untold = { dialogs: this.dialogs, more: this.more };
    this.dialogs = [];
    this.more = 0;
    return untold;
  }

  /** How many closed dialogs no result has told yet. */
  count(): number {
    return this.dialogs.length + this.more;
  }

  /** Whether a dialog is still open because closing it failed. */
  stuck(): boolean {
    return this.failed;
  }

  private cancel(dialog: OpenDialog): void {
    const before = this.closing;
    const mine = this.cancelOne(dialog);
    this.closing = Promise.all([before, mine]).then(() => undefined);
  }

  /** Never rejects: a failed close is logged and kept as `stuck`. */
  private async cancelOne(dialog: OpenDialog): Promise<void> {
    const type = dialog.facts?.type ?? "unreadable";
    const { projectId } = this.tab;
    try {
      await this.tab.send("Page.handleJavaScriptDialog", { accept: false }, CANCEL_TIMEOUT_MS);
    } catch (error) {
      // The user answered it first, or the page went away with it: nothing was closed here.
      if (error instanceof CdpError && error.kind === "protocol" && error.message.includes("No dialog is showing")) {
        this.settled(dialog);
        return;
      }
      const reason = error instanceof CdpError ? error.kind : errorMessage(error);
      this.logger?.warn("browser.dialog_cancel_failed", { projectId, type, reason });
      // With the connection gone the window is gone too, and the fleet says so; and a `Closed` that came meanwhile wins.
      if (this.open === dialog && reason !== "closed") this.failed = true;
      return;
    }
    this.settled(dialog);
    if (dialog.facts !== undefined && this.dialogs.length < DIALOGS_TOLD) this.dialogs.push(dialog.facts);
    else this.more += 1;
    this.logger?.info("browser.dialog_cancelled", { projectId, type });
  }

  private settled(dialog: OpenDialog): void {
    // The next dialog may have opened before this answer came.
    if (this.open === dialog) this.open = undefined;
    this.failed = false;
  }
}

/** Cut by character, so an emoji at the edge is not split. */
function cut(message: string): string {
  const characters = Array.from(message);
  return characters.length <= DIALOG_MESSAGE_CHARS ? message : `${characters.slice(0, DIALOG_MESSAGE_CHARS).join("")}…`;
}
