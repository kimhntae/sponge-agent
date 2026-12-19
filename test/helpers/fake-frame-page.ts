/**
 * 프레임이 있는 가짜 페이지 (T-1983) — 문서 나무마다 격리 세계·요소 목록·고정 스크립트의 답을 흉내 낸다.
 * Chrome 이 실제로 이렇게 답하는지는 여기서 보지 않는다(실제 Chrome 실측과 TC-PM-29-2).
 */
import {
  DESCRIBE_SCRIPT, FOCUS_SCRIPT, FRAME_STEP_SCRIPT, INSIDE_SCRIPT, OTHER_FRAMES_SCRIPT, OWNER_SCRIPT, PLACE_SCRIPT, READ_SCRIPT,
  SCROLL_SCRIPT, SETTLE_PROBE_SCRIPT, TARGET_SCRIPT, WATCH_SCRIPT,
} from "../../src/adapters/tools/browser/page-scripts.js";
import { createBrowserTools, type BrowserToolOptions } from "../../src/adapters/tools/browser/browser-tools.js";
import { BrowserWindows } from "../../src/adapters/tools/browser/browser-windows.js";
import { CdpError } from "../../src/platform/browser/cdp.js";
import { BrowserFleet } from "../../src/platform/browser/fleet.js";
import type { ApprovalRequest, ApprovalResult } from "../../src/contracts/security/approval.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { fakeFleetDeps, type FakeCdp } from "./fake-browser.js";
import { toolRegistryForTest } from "./test-tool-registry.js";

const SCRIPTS = {
  read: READ_SCRIPT, place: PLACE_SCRIPT, others: OTHER_FRAMES_SCRIPT, step: FRAME_STEP_SCRIPT, target: TARGET_SCRIPT, describe: DESCRIBE_SCRIPT,
  focus: FOCUS_SCRIPT, watch: WATCH_SCRIPT, settle: SETTLE_PROBE_SCRIPT, scroll: SCROLL_SCRIPT, owner: OWNER_SCRIPT, inside: INSIDE_SCRIPT,
} as const;
export type ScriptName = keyof typeof SCRIPTS;

export interface FakeElement {
  kind: string;
  label: string;
  tag?: string;
  href?: string;
}
export interface FakeDoc {
  id: string;
  url: string;
  origin?: string;
  title?: string;
  text?: string;
  elements?: FakeElement[];
  children?: FakeDoc[];
  /** 화면에 보이는가 · 바깥 문서에서 닿는가(shadow DOM 밖). */
  shown?: boolean;
  reachable?: boolean;
  /** 이 문서에 보이지만 나무에 없는 프레임(다른 프로세스)의 호스트. */
  others?: string[];
  status?: number;
}
type Arg = Record<string, unknown>;
type Answer = (doc: FakeDoc, arg: Arg) => unknown;

export class FakeFramePage {
  /** 스크립트별로 답을 바꾼다. `undefined` 를 돌려주면 기본 답. `Error` 를 돌려주면 던진다. */
  readonly answers = new Map<ScriptName, Answer>();
  readonly log: Array<{ doc: string; script: ScriptName; arg: Arg }> = [];
  /** 누를 점에서 Chrome 이 찾는 노드의 프레임. 없으면 맨 위 문서. */
  hit: { frameId?: string; tag?: string } = {};
  private worlds = new Map<string, number>();
  private docs = new Map<number, FakeDoc>();
  private next = 100;

  constructor(readonly top: FakeDoc) {}

  find(id: string, at: FakeDoc = this.top): FakeDoc | undefined {
    if (at.id === id) return at;
    for (const child of at.children ?? []) {
      const found = this.find(id, child);
      if (found) return found;
    }
    return undefined;
  }

  /** 프레임이 새 문서를 보인다: 전 세계는 사라진다. */
  navigate(id: string, over: Partial<FakeDoc>): void {
    const doc = this.find(id)!;
    this.drop(id);
    for (const key of ["origin", "text", "elements", "children", "others", "title"] as const) delete doc[key];
    Object.assign(doc, over);
  }

  drop(id: string): void {
    const world = this.worlds.get(id);
    if (world !== undefined) this.docs.delete(world);
    this.worlds.delete(id);
  }

  attach(cdp: FakeCdp): void {
    const tree = (doc: FakeDoc): Record<string, unknown> => ({
      frame: { id: doc.id, url: doc.url },
      ...(doc.children ? { childFrames: doc.children.map(tree) } : {}),
    });
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: tree(this.top) }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: this.top.id }));
    cdp.handlers.set("Page.createIsolatedWorld", async (params) => {
      const id = String(params["frameId"]);
      const doc = this.find(id);
      if (!doc) throw new CdpError("protocol", "Page.createIsolatedWorld", "No frame for given id found");
      let world = this.worlds.get(id);
      if (world === undefined) {
        world = ++this.next;
        this.worlds.set(id, world);
        this.docs.set(world, doc);
      }
      return { executionContextId: world };
    });
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      const expression = String(params["expression"]);
      for (const [name, script] of Object.entries(SCRIPTS) as Array<[ScriptName, string]>) {
        if (expression.startsWith(`${script}(`)) return { result: { value: this.answer(Number(params["contextId"]), name, JSON.parse(expression.slice(script.length + 1, -1)) as Arg) } };
      }
      return { result: {} };
    });
    cdp.handlers.set("DOM.getFrameOwner", async (params) => ({ backendNodeId: this.nodeOf(String(params["frameId"])) }));
    cdp.handlers.set("DOM.resolveNode", async (params) => ({ object: { objectId: `${String(params["backendNodeId"])}@${String(params["executionContextId"])}` } }));
    cdp.handlers.set("Runtime.callFunctionOn", async (params) => {
      const name = params["functionDeclaration"] === OWNER_SCRIPT ? "owner" : "inside";
      const arg = (params["arguments"] as Array<{ value: Arg }>)[0]!.value;
      return { result: { value: this.answer(Number(String(params["objectId"]).split("@")[1]), name, arg) } };
    });
    cdp.handlers.set("DOM.getNodeForLocation", async (_params, session) => ({ backendNodeId: 7, frameId: this.hit.frameId ?? (session ?? "").replace(/^session-/, "") }));
    cdp.handlers.set("DOM.describeNode", async () => ({ node: { nodeName: this.hit.tag ?? "BUTTON" } }));
  }

  /** 그 문서에 그 스크립트를 몇 번 물었나. */
  count(script: ScriptName, doc?: string): number {
    return this.log.filter((one) => one.script === script && (doc === undefined || one.doc === doc)).length;
  }

  private nodeOf(id: string): number {
    if (!this.find(id)) throw new CdpError("protocol", "DOM.getFrameOwner", "Frame with the given id was not found.");
    return 5000;
  }

  private answer(world: number, script: ScriptName, arg: Arg): unknown {
    const doc = this.docs.get(world);
    if (!doc) throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
    this.log.push({ doc: doc.id, script, arg });
    const over = this.answers.get(script)?.(doc, arg);
    if (over instanceof Error) throw over;
    return over ?? this.usual(doc, script, arg);
  }

  private usual(doc: FakeDoc, script: ScriptName, arg: Arg): unknown {
    const origin = doc.origin ?? (URL.canParse(doc.url) ? new URL(doc.url).origin : "null");
    const elements = doc.elements ?? [];
    const own = elements[Number(arg["n"]) - 1];
    const shown = (doc.children ?? []).filter((c) => c.shown !== false).length + (doc.others?.length ?? 0);
    switch (script) {
      case "read": {
        const text = doc.text ?? "";
        const listed = elements.slice(0, Number(arg["maxElements"])).map((e, i) => ({ n: i + 1, kind: e.kind, label: e.label, ...(e.href ? { href: e.href } : {}) }));
        return {
          title: doc.title ?? doc.id, url: doc.url, origin, text: text.slice(0, Number(arg["maxChars"]) + 1), textLength: text.length, elements: listed,
          more: elements.length - listed.length, ...(shown > 0 ? { frames: shown } : {}), ...(doc.status ? { status: doc.status } : {}),
        };
      }
      case "place":
        return { url: doc.url, origin };
      case "others":
        return doc.others ?? [];
      case "owner": {
        const child = this.find(String(arg["id"]));
        return { shown: child?.shown !== false, reachable: child?.reachable !== false };
      }
      case "step": {
        const [x, y] = arg["at"] as [number, number];
        return { ok: true, x: x + 100, y: y + 50 };
      }
      case "target": {
        if (!own) return { ok: false, reason: "missing" };
        const [x, y] = (arg["at"] as [number, number] | undefined) ?? [10, 20];
        return { ok: true, x, y, kind: own.kind, ...(arg["typing"] === true && own.kind === "textbox" ? { press: true } : {}) };
      }
      case "describe":
        return own
          ? { ok: true, tag: own.tag ?? own.kind, kind: own.kind, label: own.label, pageUrl: doc.url, fieldName: own.label, ...(own.href ? { href: own.href } : {}), ...(own.kind === "textbox" ? { role: "textbox" } : {}) }
          : { ok: false, reason: "missing" };
      case "focus": {
        if (arg["frame"] !== undefined) return { ok: true };
        const holder = { tag: own?.tag ?? own?.kind ?? "body", name: own?.label ?? "", by: { tag: own?.tag ?? "body", label: own?.label ?? "" } };
        if (arg["receiver"] === true || arg["pressed"] === true) return { ok: true, holder: { ...holder, place: "receiver" } };
        return arg["field"] === true ? { ok: true, holder: { ...holder, place: "chosen" } } : { ok: true };
      }
      case "watch":
        return { ok: true, ...(shown > 0 ? { frames: true } : {}) };
      case "settle":
        return { sinceStartMs: 500, sinceLastMs: 500, changes: 0, ...(shown > 0 ? { frames: true } : {}) };
      case "scroll":
        return { y: 0, max: 0 };
      case "inside":
        return true;
    }
  }
}

type Grant = { site: string; window: "anonymous" | "logged-in" };

/** 프레임 페이지 위의 브라우저 도구 한 벌. `attach` 를 주면 그 가짜 Chrome 위에서 돈다(`laid-out-page.ts`). `grants` 는 살아 있는 배열이라 도중에 철회할 수 있다. */
export function framePageTools(top: FakeDoc, over: Partial<BrowserToolOptions> & { grants?: never; answer?: ApprovalResult; persistent?: Grant[]; session?: Grant[]; onAsk?: () => void; attach?: (cdp: FakeCdp) => void } = {}) {
  const page = new FakeFramePage(top);
  const { answer = "once", onAsk, attach = (cdp) => page.attach(cdp), persistent: given, session: givenSession, ...options } = over;
  const host = new URL(top.url).hostname;
  const persistent: Grant[] = given ?? (["anonymous", "logged-in"] as const).map((window) => ({ site: host, window }));
  const session: Grant[] = givenSession ?? [];
  const asked: ApprovalRequest[] = [];
  const logs: Array<{ event: string; data: unknown }> = [];
  const record = (event: string, data: unknown) => void logs.push({ event, data });
  const logger = { info: record, warn: record, debug: record, error: record };
  const fake = fakeFleetDeps({ spacingMs: 0 }, attach);
  const registry = toolRegistryForTest(
    createBrowserTools({
      fleet: new BrowserFleet(fake.deps),
      windows: new BrowserWindows(),
      grants: { view: () => ({ session: session.map((g) => ({ ...g, domain: false })), persistent: persistent.map((g) => ({ ...g, domain: false })) }), add: () => ({ ok: true }) },
      sessionKey: normalizeStoreSessionKey("project:daily:cli"),
      getTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
      channelType: () => "cli",
      requestApproval: async (request) => {
        asked.push(request);
        onAsk?.();
        return answer;
      },
      homeDir: "/nonexistent",
      resolveHost: async () => ["93.184.216.34"],
      wait: async () => undefined,
      logger: logger as never,
      ...options,
    }),
  );
  const run = (name: string, input: Record<string, unknown>): Promise<string> => registry.executeTool(name, input).then(String, String);
  const cdp = () => fake.launched[0]!.cdp;
  /** 실제로 간 입력만: 누르기 자리·글자·키. */
  const inputs = () =>
    cdp().sent.flatMap((c) => {
      if (c.method === "Input.insertText") return [`text ${String(c.params["text"])}`];
      if (c.method === "Input.dispatchKeyEvent") return [String(c.params["type"])];
      if (c.method === "Input.dispatchMouseEvent" && c.params["type"] === "mousePressed") return [`press ${String(c.params["x"])},${String(c.params["y"])}`];
      return [];
    });
  return {
    page, asked, logs, persistent, session, cdp, inputs, run,
    open: (window: "anonymous" | "logged-in" = "anonymous") => run("browser_open", { url: top.url, window }),
    read: (input: Record<string, unknown> = {}) => run("browser_read", input),
    click: (element: number) => run("browser_click", { element }),
    type: (element: number, submit = false) => run("browser_type", { element, text: "글자", ...(submit ? { submit } : {}) }),
  };
}
