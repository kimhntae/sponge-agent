/**
 * adapters/tools/browser/page-frames.ts
 *
 * The frames of a window's page (T-1983): which ones are read, how their elements join the page's numbers, and what has to
 * hold before something inside one is pressed or typed into. `page-scripts.ts` works on one document; this joins them.
 *
 * - **Which frames are read.** Frames of the page's own process, in sight, whose host this window may show — the same rule as
 *   for the window itself (spec PM-26, `core/security/browser-frames.ts`). A frame inside one that is not read is not read
 *   either: the outer one decides what shows there. A frame of another process is not in Chrome's frame tree; it is only
 *   named. Nothing a frame that was not read holds is passed on, only its host.
 * - **Every look is judged by its own answer.** A frame's address is the page's to change, so the address comes with the read
 *   itself and is judged again: what another site answered is dropped.
 * - **Numbers.** The top document's elements come first, then each frame's, in the order of the frame tree. `ReadFrame.first`
 *   is how many come before a frame, so number N is element `N - first` of that frame's own list.
 * - **Limits.** `FRAMES_READ`, `FRAME_DEPTH`, `FRAMES_LOOKED_AT`; the text shares the caller's limit with the top document,
 *   which comes first; elements of frames have a limit of their own, so a page with many elements does not hide an editor in
 *   a frame. What of a frame shows on the screen is worked out from where its element stands (`seenThrough`, T-2031), so its list
 *   starts there too. What the limits leave out is counted with the frames not read.
 * - **Before acting** (`holds`): every document from the top to the frame still shows the host it showed when read, and the
 *   window may still show it. `climb` carries a point out to the window and checks at every step that the frame is on top.
 *   The caller sends the last check of all steps at once, so no more than one round trip is left before the press, as on the
 *   page itself (T-1994).
 *
 * Measured on Chrome 158: the worlds of one frame are gone with its document, an element found through `DOM.getFrameOwner` is
 * the same object `elementFromPoint` answers with, and `scrollIntoView` in a frame also scrolls the pages around it.
 */
import { randomUUID } from "node:crypto";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { parseFrameOwner, parseFrameTree, parseIsolatedWorld, parseResolvedNode, parseRuntimeValue, type FrameNode } from "../../../contracts/browser/cdp-results.js";
import {
  parseDocumentPlace,
  parseFrameOwnerLook,
  parseFrameStep,
  parseNodeInside,
  parseOtherFrames,
  parsePageSnapshot,
  type FrameOwnerLook,
  type NamedElement,
  type PageRead,
} from "../../../contracts/tools/browser.js";
import { approvableHost, frameAddress, groupUnreadFrames } from "../../../core/security/browser-frames.js";
import { fillTemplate } from "../../../core/text/template.js";
import { CdpError, unexpectedAnswer } from "../../../platform/browser/cdp.js";
import type { BrowserTab } from "../../../platform/browser/fleet.js";
import { FRAME_STEP_SCRIPT, INSIDE_SCRIPT, OTHER_FRAMES_SCRIPT, OWNER_SCRIPT, PLACE_SCRIPT, callScript, readExpression, type FrameView } from "./page-scripts.js";

const COPY = MODEL_COPY.results.browser;

type OwnerPlace = NonNullable<FrameOwnerLook["at"]>;
const NOTHING_LEFT = { above: 0, below: 0, stuck: 0 };

/** How many frames one page read takes in. */
export const FRAMES_READ = 20;
/** How many frames deep: a blog's article frame and the editor and widgets inside it. */
export const FRAME_DEPTH = 3;
/** How many frames are asked whether they are in sight — each takes three commands. */
export const FRAMES_LOOKED_AT = 60;

/** A document of the page: the top one, or a frame's. */
export interface PageDocument {
  /** Chrome's id of the frame. */
  readonly id: string;
  /** The script world the numbers of this document live in. */
  readonly world: number;
  /** The address the document is judged by, and its host. */
  readonly address: string;
  readonly host: string;
  /** The document around it; absent for the top one. */
  readonly around?: PageDocument;
  /** What of a frame's window shows, and whether scrolling the page moves it (T-2031). Absent when its owner did not say. */
  readonly seen?: { readonly view: FrameView; readonly stuck: boolean };
}

/** A frame's document. */
export interface FrameDocument extends PageDocument {
  readonly around: PageDocument;
}

/** A frame of the last read, with where its element numbers start. */
export interface ReadFrame extends FrameDocument {
  readonly first: number;
  readonly count: number;
}

/** One read of the page with its frames. `top` is the top document alone, which block checks go by. */
export interface FramedRead {
  readonly whole: PageRead;
  readonly top: PageRead;
  readonly frames: readonly ReadFrame[];
  /** The line about frames that were not read; absent when there are none. */
  readonly unread?: string;
}

/** What a read takes in. `maxFrameElements`: how many elements of all frames together are listed. */
export interface FramedReadArgs {
  readonly maxChars: number;
  readonly maxElements: number;
  readonly maxFrameElements: number;
  readonly replaceList: boolean;
  /** List what shows on the screen first (T-2031), in every document. */
  readonly nearest?: boolean;
  /** Numbers given out after a press, by the world of their document (T-2031). */
  readonly told?: ReadonlyMap<number, readonly number[]>;
}

/** One step of a point on its way out of a frame: the document it is checked in, and the point on both sides. */
export interface FrameStep {
  readonly around: PageDocument;
  readonly id: string;
  readonly inside: readonly [number, number];
  readonly outside: readonly [number, number];
}

export type StepRefusal = { readonly reason: "missing" | "hidden" | "moved" } | { readonly reason: "covered" | "frame"; readonly by: NamedElement };

export interface PageFramesDeps {
  readonly evaluate: (tab: BrowserTab, contextId: number, expression: string) => Promise<unknown>;
  /** Whether this window may show `host` now. */
  readonly mayShow: (host: string) => boolean;
  readonly timeoutMs: number;
}

/** The page's documents as they are now: the frames that can be read, and the hosts of those that cannot (empty when unknown). */
export interface OpenedFrames {
  readonly top: PageDocument;
  readonly frames: readonly FrameDocument[];
  readonly unread: readonly string[];
  /** Per document, the frames in it whose element was found — the others in sight are named by `OTHER_FRAMES_SCRIPT`. */
  readonly found: ReadonlyMap<PageDocument, readonly string[]>;
}

export class PageFrames {
  constructor(
    private readonly tab: BrowserTab,
    private readonly deps: PageFramesDeps,
  ) {}

  /** Reads the top document in `world` and every frame this window may read. A failure of a frame never fails the read. */
  async read(world: number, args: FramedReadArgs): Promise<FramedRead> {
    const { maxChars, maxElements, maxFrameElements, replaceList } = args;
    const rules = (document: number) => {
      const told = args.told?.get(document);
      return { replaceList, ...(args.nearest ? { nearest: true } : {}), ...(told ? { told } : {}) };
    };
    const top = await this.readDocument(world, { maxChars, maxElements, ...rules(world) });
    if (top.frames === undefined) return { whole: top, top, frames: [] };
    const { top: page, frames: opened, unread, found } = await this.open(world, args.nearest === true);
    const hosts = [...unread];
    const frames: ReadFrame[] = [];
    const read = new Map<PageDocument, PageRead>([[page, top]]);
    const elements = [...top.elements];
    let text = top.text;
    let more = top.more;
    let rest = top.more === 0 ? NOTHING_LEFT : top.rest;
    const moved = [...(top.moved ?? [])];
    const given = [...(top.given ?? [])];
    let listed = 0;
    let numbered = top.elements.length + top.more;
    for (const frame of opened) {
      const header = fillTemplate(COPY.frameText, { host: frame.host });
      const room = Math.max(0, maxChars - text.length - header.length - 3);
      // Not read when the frame around it turned out not to be the page it was.
      const one = read.has(frame.around) ? await this.readFrame(frame, { maxChars: room, maxElements: maxFrameElements - listed, ...rules(frame.world), ...(args.nearest ? frame.seen : {}) }) : frame.host;
      if (typeof one === "string") {
        hosts.push(one);
        continue;
      }
      read.set(frame, one);
      const count = one.elements.length + one.more;
      frames.push({ ...frame, first: numbered, count });
      const first = numbered;
      elements.push(...one.elements.map((e) => ({ ...e, n: e.n + first, frame: frame.host })));
      const body = one.text.trim();
      if (body !== "" && text.length <= maxChars) text = [text, "", header, body].join("\n");
      listed += one.elements.length;
      more += one.more;
      rest = one.more === 0 ? rest : rest && one.rest && { above: rest.above + one.rest.above, below: rest.below + one.rest.below, stuck: rest.stuck + one.rest.stuck };
      moved.push(...(one.moved ?? []).map((n) => n + first));
      given.push(...(one.given ?? []).map((facts) => ({ ...facts, n: facts.n + first })));
      numbered += count;
    }
    for (const [document, one] of read) if (one.frames !== undefined) hosts.push(...(await this.otherFrames(document, found.get(document) ?? [])));
    const line = unreadLine(hosts);
    return { whole: { ...top, text, elements, more, rest, moved, given }, top, frames, ...(line === undefined ? {} : { unread: line }) };
  }

  /** The frames of the page as it is now, each with a world, without reading them — in the order their elements are numbered. `places`: also what of each shows. */
  async open(world: number, places = false): Promise<OpenedFrames> {
    const root = await this.tree();
    const top = topOf(root, world);
    const frames: FrameDocument[] = [];
    const unread: string[] = [];
    const found = new Map<PageDocument, readonly string[]>();
    let looks = FRAMES_LOOKED_AT;
    const walk = async (around: PageDocument, node: FrameNode, depth: number): Promise<void> => {
      const looked = (node.childFrames ?? []).slice(0, looks);
      looks -= looked.length;
      const owners = await this.keepOwners(around, looked, places);
      found.set(around, owners.kept);
      for (const child of owners.outOfReach) unread.push(hostInTree(child));
      for (const child of owners.shown) {
        const opened = depth > FRAME_DEPTH || frames.length >= FRAMES_READ ? hostInTree(child) : await this.document(child, around);
        if (typeof opened === "string") {
          unread.push(opened);
          continue;
        }
        const at = owners.places.get(child);
        const document = at === undefined ? opened : { ...opened, seen: seenThrough(around, at) };
        frames.push(document);
        await walk(document, child, depth + 1);
      }
    };
    await walk(top, root, 1);
    return { top, frames, unread, found };
  }

  /** The top document, as the window shows it now. */
  async topDocument(world: number): Promise<PageDocument> {
    return topOf(await this.tree(), world);
  }

  /** The document of frame `id` inside `around` with a world of its own, when this window may act in it. */
  async childDocument(around: PageDocument, id: string): Promise<FrameDocument | undefined> {
    const child = (await this.children(around)).find((one) => one.frame.id === id);
    const document = child === undefined ? "" : await this.document(child, around);
    return typeof document === "string" ? undefined : document;
  }

  /** Keeps the elements that show the frames inside `around`, as they are now: an editor may make its input frame only when pressed. */
  async keepChildren(around: PageDocument): Promise<void> {
    await this.keepOwners(around, (await this.children(around)).slice(0, FRAMES_LOOKED_AT));
  }

  /**
   * Whether every document from the top to `document` still shows the host it did when read and may still be shown. Returns
   * the address of the document and of the top one now, or undefined. All of it is asked at once.
   */
  async holds(document: PageDocument): Promise<{ readonly address: string; readonly topAddress: string } | undefined> {
    const chain = chainOf(document);
    let places: unknown[];
    try {
      places = await Promise.all(chain.map((one) => this.deps.evaluate(this.tab, one.world, callScript(PLACE_SCRIPT, {}))));
    } catch (error) {
      // A world is gone with its document: the frame shows another page.
      if (gone(error)) return undefined;
      throw error;
    }
    let address: string | undefined;
    let topAddress: string | undefined;
    for (const [i, one] of chain.entries()) {
      const place = parseDocumentPlace(places[i]);
      if (!place.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected document place");
      address = i === 0 ? place.value.url : frameAddress(place.value, address);
      const host = address === undefined ? undefined : approvableHost(address);
      if (address === undefined || host !== one.host || (i > 0 && !this.deps.mayShow(host))) return undefined;
      topAddress ??= address;
    }
    return address === undefined || topAddress === undefined ? undefined : { address, topAddress };
  }

  /** Carries a point of `frame` out to the window; a refusal names the outermost step that fails first on the way. */
  async climb(frame: PageDocument, point: readonly [number, number]): Promise<readonly FrameStep[] | StepRefusal> {
    const steps: FrameStep[] = [];
    let inside = point;
    for (let at: PageDocument = frame; at.around !== undefined; at = at.around) {
      const step = await this.step({ around: at.around, id: at.id, inside });
      if ("reason" in step) return step;
      steps.push({ around: at.around, id: at.id, inside, outside: step.at });
      inside = step.at;
    }
    return steps;
  }

  /** One step: where the point comes out, or — with `outside` — whether it still comes out there. */
  async step(step: Omit<FrameStep, "outside"> & { readonly outside?: readonly [number, number] }): Promise<{ readonly at: readonly [number, number] } | StepRefusal> {
    let raw: unknown;
    try {
      raw = await this.deps.evaluate(this.tab, step.around.world, callScript(FRAME_STEP_SCRIPT, { id: step.id, at: step.inside, ...(step.outside ? { to: step.outside } : {}) }));
    } catch (error) {
      if (gone(error)) return { reason: "missing" };
      throw error;
    }
    const answer = parseFrameStep(raw);
    if (!answer.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected frame step");
    return answer.value.ok ? { at: [answer.value.x, answer.value.y] } : answer.value;
  }

  /** Whether the node Chrome found at a point is element `n` of `document`'s list or inside it. */
  async nodeInside(document: PageDocument, backendNodeId: number, n: number): Promise<boolean> {
    const inside = parseNodeInside(await this.callOn(document.world, backendNodeId, INSIDE_SCRIPT, { n }));
    if (!inside.ok) throw unexpectedAnswer("Runtime.callFunctionOn", "unexpected answer about a node");
    return inside.value;
  }

  private async tree(): Promise<FrameNode> {
    const tree = parseFrameTree(await this.tab.send("Page.getFrameTree"));
    if (!tree.ok) throw unexpectedAnswer("Page.getFrameTree", "unexpected result");
    return tree.value.frameTree;
  }

  private async children(around: PageDocument): Promise<readonly FrameNode[]> {
    const find = (node: FrameNode): FrameNode | undefined => {
      if (node.frame.id === around.id) return node;
      for (const child of node.childFrames ?? []) {
        const found = find(child);
        if (found) return found;
      }
      return undefined;
    };
    return find(await this.tree())?.childFrames ?? [];
  }

  private async readDocument(world: number, args: Parameters<typeof readExpression>[0]): Promise<PageRead> {
    const read = parsePageSnapshot(await this.deps.evaluate(this.tab, world, readExpression(args)));
    if (!read.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected page read");
    return read.value;
  }

  /** The frame's read, or the host it turned out to show (empty when unknown) when that is not the one it was opened for. */
  private async readFrame(frame: PageDocument, args: Parameters<typeof readExpression>[0]): Promise<PageRead | string> {
    let read: PageRead;
    try {
      read = await this.readDocument(frame.world, args);
    } catch (error) {
      if (error instanceof CdpError) return frame.host;
      throw error;
    }
    const address = frameAddress({ url: read.url, origin: read.origin ?? "" }, frame.around?.address);
    const host = address === undefined ? undefined : approvableHost(address);
    return host === frame.host && this.deps.mayShow(host) ? read : (host ?? "");
  }

  /** The document a frame shows with a world of its own, or the host that keeps it from being read (empty when unknown). */
  private async document(node: FrameNode, around: PageDocument): Promise<FrameDocument | string> {
    const named = hostInTree(node);
    // Judged before anything is asked of the frame; a frame without an address of its own is judged by its origin below.
    if (named !== "" && !this.deps.mayShow(named)) return named;
    try {
      const world = await createWorld(this.tab, node.frame.id, "sponge");
      const place = parseDocumentPlace(await this.deps.evaluate(this.tab, world, callScript(PLACE_SCRIPT, {})));
      const address = place.ok ? frameAddress(place.value, around.address) : undefined;
      const host = address === undefined ? undefined : approvableHost(address);
      if (address === undefined || host === undefined) return "";
      return this.deps.mayShow(host) ? { id: node.frame.id, world, address, host, around } : host;
    } catch (error) {
      // The frame went away or its page changed meanwhile: counted as not read.
      if (error instanceof CdpError) return named;
      throw error;
    }
  }

  /** Keeps the elements that show `children` in the world of `around`: all that were found (`kept`), and those in sight. */
  private async keepOwners(
    around: PageDocument,
    children: readonly FrameNode[],
    places = false,
  ): Promise<{ readonly kept: readonly string[]; readonly shown: readonly FrameNode[]; readonly outOfReach: readonly FrameNode[]; readonly places: ReadonlyMap<FrameNode, OwnerPlace> }> {
    const pass = randomUUID();
    const looks = await Promise.all(
      children.map(async (child) => {
        try {
          const owner = parseFrameOwner(await this.tab.send("DOM.getFrameOwner", { frameId: child.frame.id }, this.deps.timeoutMs));
          if (!owner.ok) return undefined;
          const look = parseFrameOwnerLook(await this.callOn(around.world, owner.value.backendNodeId, OWNER_SCRIPT, { id: child.frame.id, pass, ...(places ? { place: true } : {}) }));
          return look.ok ? look.value : undefined;
        } catch (error) {
          if (error instanceof CdpError) return undefined;
          throw error;
        }
      }),
    );
    return {
      kept: children.filter((_, i) => looks[i]?.reachable === true).map((child) => child.frame.id),
      shown: children.filter((_, i) => looks[i]?.shown === true && looks[i]?.reachable === true),
      outOfReach: children.filter((_, i) => looks[i]?.shown === true && looks[i]?.reachable === false),
      places: new Map(children.flatMap((child, i) => (looks[i]?.at === undefined ? [] : [[child, looks[i].at] as const]))),
    };
  }

  private async otherFrames(document: PageDocument, ids: readonly string[]): Promise<readonly string[]> {
    try {
      const others = parseOtherFrames(await this.deps.evaluate(this.tab, document.world, callScript(OTHER_FRAMES_SCRIPT, { ids })));
      return others.ok ? others.value : [""];
    } catch (error) {
      if (error instanceof CdpError) return [""];
      throw error;
    }
  }

  private async callOn(world: number, backendNodeId: number, script: string, arg: Record<string, unknown>): Promise<unknown> {
    const node = parseResolvedNode(await this.tab.send("DOM.resolveNode", { backendNodeId, executionContextId: world }, this.deps.timeoutMs));
    if (!node.ok) throw unexpectedAnswer("DOM.resolveNode", "unexpected result");
    const { objectId } = node.value.object;
    const answer = parseRuntimeValue(
      await this.tab.send("Runtime.callFunctionOn", { objectId, functionDeclaration: script, arguments: [{ value: arg }], returnByValue: true }, this.deps.timeoutMs),
    );
    await this.tab.send("Runtime.releaseObject", { objectId }, this.deps.timeoutMs);
    if (!answer.ok || answer.value.exceptionDetails) throw unexpectedAnswer("Runtime.callFunctionOn", "unexpected result");
    return answer.value.result.value;
  }
}

/** The documents from the top one down to `document`. */
export function chainOf(document: PageDocument): readonly PageDocument[] {
  return document.around === undefined ? [document] : [...chainOf(document.around), document];
}

/** A script world in a frame. The same name gives the same world for as long as the frame's document stays (measured, Chrome 158). */
export async function createWorld(tab: BrowserTab, frameId: string, worldName: string): Promise<number> {
  const world = parseIsolatedWorld(await tab.send("Page.createIsolatedWorld", { frameId, worldName, grantUniveralAccess: false }));
  if (!world.ok) throw unexpectedAnswer("Page.createIsolatedWorld", "unexpected result");
  return world.value.executionContextId;
}

/** Whether a question failed because its world went away with the document. */
export function gone(error: unknown): boolean {
  return error instanceof CdpError && error.kind === "protocol";
}

/** What of a frame's window shows through the documents around it, in its own pixels (T-2031). A frame shown at another scale is a little off. */
function seenThrough(around: PageDocument, at: OwnerPlace): NonNullable<PageDocument["seen"]> {
  const view = around.seen?.view ?? { top: 0, bottom: at.window };
  return { view: { top: view.top - at.top, bottom: view.bottom - at.top }, stuck: at.stuck || around.seen?.stuck === true };
}

function topOf(root: FrameNode, world: number): PageDocument {
  return { id: root.frame.id, world, address: root.frame.url, host: approvableHost(root.frame.url) ?? "" };
}

function hostInTree(node: FrameNode): string {
  return approvableHost(node.frame.url) ?? "";
}

function unreadLine(hosts: readonly string[]): string | undefined {
  if (hosts.length === 0) return undefined;
  const { named, more } = groupUnreadFrames(hosts);
  const parts = named.map(({ host, count }) => (count === 1 ? host : fillTemplate(COPY.unreadFrameHost, { host, count })));
  if (more > 0) parts.push(fillTemplate(COPY.unreadFrameMore, { count: more }));
  return fillTemplate(COPY.unreadFrames, { count: hosts.length, hosts: parts.join(", ") });
}
