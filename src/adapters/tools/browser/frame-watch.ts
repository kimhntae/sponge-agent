/**
 * adapters/tools/browser/frame-watch.ts
 *
 * Counts changes inside the page's frames while the tool waits for the page to go quiet (T-1983): a press in a frame
 * usually changes only that frame, which the watch of the top document does not see.
 *
 * - Only frames the window may read are watched — a frame that was not read must not prolong the wait either.
 * - A frame whose document went away counts as changed just now. Its new document, and any frame that came up meanwhile, is
 *   found by `follow`, asked once the page looks quiet, and is then waited on too. The caller's cap ends it all.
 */
import { parseSettleProbe, parseWatchStarted, type SettleProbe } from "../../../contracts/tools/browser.js";
import { unexpectedAnswer } from "../../../platform/browser/cdp.js";
import { gone, type PageDocument, type PageFrames } from "./page-frames.js";
import { SETTLE_PROBE_SCRIPT, WATCH_SCRIPT, callScript } from "./page-scripts.js";

/** The element about to be pressed, when it is in a frame. `n` is its number in that frame's own list. */
export interface PressedInFrame {
  readonly document: PageDocument;
  readonly n: number;
  readonly by?: "key";
}

export class FrameWatch {
  private readonly watched = new Map<string, PageDocument>();
  private readonly seen = new Set<string>();

  constructor(
    private readonly frames: PageFrames,
    private readonly ask: (document: PageDocument, expression: string) => Promise<unknown>,
    private readonly pressed?: PressedInFrame,
  ) {}

  /** Starts watching the pressed element's frame. False when its document is gone. */
  async startPressed(): Promise<boolean> {
    if (this.pressed === undefined) return true;
    const { document, n, by } = this.pressed;
    return this.start(document, { n, ...(by ? { by } : {}) });
  }

  /** Watches every readable frame not watched before; whether there was one. `world`: the top document's. */
  async follow(world: number): Promise<boolean> {
    let added = false;
    for (const document of (await this.frames.open(world)).frames) {
      if (!this.seen.has(keyOf(document)) && (await this.start(document, {}))) added = true;
    }
    return added;
  }

  /** The time since the last change in any watched frame, and what the pressed element's watch saw. */
  async probe(stop: boolean): Promise<{ readonly sinceLastMs: number; readonly press?: SettleProbe["press"] }> {
    let sinceLastMs = Number.POSITIVE_INFINITY;
    let press: SettleProbe["press"];
    for (const [key, document] of [...this.watched]) {
      let raw: unknown;
      try {
        raw = await this.ask(document, callScript(SETTLE_PROBE_SCRIPT, { stop }));
      } catch (error) {
        if (!gone(error)) throw error;
        this.watched.delete(key);
        sinceLastMs = 0;
        continue;
      }
      const probe = parseSettleProbe(raw);
      if (!probe.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected settle result");
      sinceLastMs = Math.min(sinceLastMs, probe.value.sinceLastMs);
      press = probe.value.press ?? press;
    }
    return { sinceLastMs, ...(press ? { press } : {}) };
  }

  private async start(document: PageDocument, arg: Record<string, unknown>): Promise<boolean> {
    this.seen.add(keyOf(document));
    let raw: unknown;
    try {
      raw = await this.ask(document, callScript(WATCH_SCRIPT, arg));
    } catch (error) {
      if (gone(error)) return false;
      throw error;
    }
    if (!parseWatchStarted(raw).ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected watch result");
    this.watched.set(keyOf(document), document);
    return true;
  }
}

function keyOf(document: PageDocument): string {
  return `${document.id} ${String(document.world)}`;
}
