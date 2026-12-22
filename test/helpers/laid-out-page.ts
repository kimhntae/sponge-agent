/**
 * 자리가 있는 가짜 페이지 (T-2031·T-2032) — 실제 페이지 스크립트를 linkedom 문서 위에서 그대로 돌린다. 자리는 마크업의
 * `data-b="왼쪽,위,폭,높이"`(문서 좌표, 없으면 0×0)와 `style` 이 말하고, 맨 위 요소·`label.control`·`labels` 는 여기서 계산한다.
 * 실제 Chrome 이 이렇게 답하는지는 여기서 보지 않는다(TC-BROWSER-01 ⑪).
 */
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { DESCRIBE_SCRIPT, READ_SCRIPT, TARGET_SCRIPT, callScript } from "../../src/adapters/tools/browser/page-scripts.js";
import { parseElementDescription, parseElementTarget, parsePageSnapshot } from "../../src/contracts/tools/browser.js";
import { CdpError } from "../../src/platform/browser/cdp.js";
import { quietSettleAnswer, type FakeCdp } from "./fake-browser.js";

export const VIEW = { width: 800, height: 600 };
/** 테스트가 쓰는 만큼의 요소. */
export interface PageNode {
  readonly id: string;
  readonly tagName: string;
  readonly parentElement: PageNode | null;
  readonly children: ArrayLike<PageNode>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  contains(other: PageNode): boolean;
  querySelector(selector: string): PageNode | null;
  replaceWith(node: PageNode): void;
  cloneNode(deep?: boolean): PageNode;
  insertAdjacentHTML(where: string, html: string): void;
  append(node: PageNode): void;
  remove(): void;
  checked?: boolean;
}
type Css = Record<string, string>;

export class LaidOutPage {
  scrollY = 0;
  url = "https://a.com/p";
  /** 묻는 횟수: 자리·스타일·점. */
  asks = 0;
  readonly context: vm.Context;
  private readonly document: { getElementById(id: string): PageNode | null; querySelectorAll(selector: string): ArrayLike<PageNode>; querySelector(selector: string): PageNode | null; body: PageNode; documentElement: PageNode };
  private world = 1;
  private readonly styles = new Map<string, Css>();

  constructor(html: string, readonly pageHeight = 5000) {
    const { document } = parseHTML(`<html><head><title>t</title></head><body>${html}</body></html>`);
    this.document = document as never;
    const self = this;
    const define = (props: Record<string, PropertyDescriptor>) => {
      for (const el of [document.documentElement, ...Array.from(document.querySelectorAll("*"))]) Object.defineProperties(el, props);
    };
    this.equip = () =>
      define({
        getBoundingClientRect: { configurable: true, value(this: PageNode) { self.asks += 1; return self.rect(this); } },
        select: { configurable: true, value: () => undefined },
        getClientRects: { configurable: true, value: () => [] },
        scrollIntoView: { configurable: true, value(this: PageNode) { const r = self.rect(this); if (!self.fixed(this)) self.scrollY = Math.max(0, r.top + self.scrollY + r.height / 2 - VIEW.height / 2); } },
        isContentEditable: { configurable: true, value: false },
        control: { configurable: true, get(this: PageNode) { return self.control(this); } },
        labels: { configurable: true, get(this: PageNode) { return Array.from(self.document.querySelectorAll("label")).filter((label) => self.control(label) === this); } },
        offsetParent: { configurable: true, get(this: PageNode) { for (let at = this.parentElement; at; at = at.parentElement) if ((self.css(at)["position"] ?? "static") !== "static") return at; return self.document.body; } },
        scrollHeight: { configurable: true, get: () => self.pageHeight },
      });
    this.equip();
    Object.defineProperty(document, "elementFromPoint", { value: (x: number, y: number) => { this.asks += 1; return this.hit(x, y); } });
    Object.defineProperty(document, "createRange", {
      value: () => {
        let node: { parentElement: PageNode } | undefined;
        // 글의 자리는 그 글이 든 요소의 `data-t` 가 말한다.
        return {
          selectNodeContents: (n: never) => void (node = n),
          getClientRects: () => {
            const at = node?.parentElement.getAttribute("data-t");
            return at ? [self.box(at, node!.parentElement)] : [];
          },
        };
      },
    });
    const getComputedStyle = (el: PageNode, part?: string) => {
      this.asks += 1;
      // `data-before`·`data-after`: 그 자리에 스타일로 그린 글. Chrome 처럼 따옴표 문자열로 답한다(T-2039 측정).
      if (part) {
        const content = el.getAttribute(`data-${part.slice(2)}`);
        return { display: "inline", visibility: "visible", opacity: "1", fontSize: "16px", ...this.declared(el.getAttribute(`data-${part.slice(2)}-style`) ?? ""), content: content ?? "none" };
      }
      return {
        display: "block", opacity: "1", position: "static", zIndex: "auto", overflowX: "visible", overflowY: "visible", transform: "none", cursor: "auto", clip: "auto", clipPath: "none",
        ...this.css(el), visibility: this.inherited(el, "visibility") ?? "visible", pointerEvents: this.inherited(el, "pointerEvents") ?? "auto",
      };
    };
    const globals: Record<string, unknown> = { document, getComputedStyle, getSelection: () => null, innerWidth: VIEW.width, innerHeight: VIEW.height, origin: "https://a.com" };
    this.context = vm.createContext(globals);
    Object.defineProperty(globals, "scrollY", { get: () => this.scrollY });
    Object.defineProperty(globals, "location", { get: () => ({ href: this.url }) });
    globals["window"] = globals;
  }

  /** 마크업을 바꾼 뒤 새 요소에 자리를 준다. */
  readonly equip: () => void;

  id(id: string): PageNode {
    const el = this.document.getElementById(id);
    if (!el) throw new Error(`no #${id}`);
    return el;
  }

  ask(script: string, arg: Record<string, unknown>): unknown {
    return JSON.parse(JSON.stringify(vm.runInContext(callScript(script, arg), this.context)));
  }

  read(arg: Record<string, unknown> = {}) {
    const parsed = parsePageSnapshot(this.ask(READ_SCRIPT, { maxChars: 1000, maxElements: 150, replaceList: true, ...arg }));
    if (!parsed.ok) throw new Error("unexpected read");
    return parsed.value;
  }

  describe(n = 1) {
    const parsed = parseElementDescription(this.ask(DESCRIBE_SCRIPT, { n, typing: false }));
    if (!parsed.ok) throw new Error("unexpected description");
    return parsed.value;
  }

  target(n = 1, at?: [number, number]) {
    const parsed = parseElementTarget(this.ask(TARGET_SCRIPT, { n, typing: false, ...(at ? { at } : {}) }));
    if (!parsed.ok) throw new Error("unexpected target");
    return parsed.value;
  }

  /** 새 문서로 갈아 끼운 것처럼: 격리 세계를 새로 만든다. */
  newDocument(): void {
    this.world += 1;
    for (const name of ["__spongeElements", "__spongeStands", "__spongeTold", "__spongeMarks"]) vm.runInContext(`globalThis.${name} = undefined`, this.context);
  }

  /** 실제 스크립트를 이 문서에서 돌리는 가짜 Chrome. `onMouse` 는 마우스가 닿았을 때, `onPress` 는 눌렀을 때 불린다. */
  attach(cdp: FakeCdp, on: { mouse?: () => void; press?: (x: number, y: number) => void } = {}): void {
    cdp.handlers.set("Page.getFrameTree", async () => ({ frameTree: { frame: { id: "T", url: this.url } } }));
    cdp.handlers.set("Page.navigate", async () => ({ frameId: "T" }));
    cdp.handlers.set("Page.createIsolatedWorld", async () => ({ executionContextId: this.world }));
    cdp.handlers.set("Runtime.evaluate", async (params) => {
      if (params["contextId"] !== this.world) throw new CdpError("protocol", "Runtime.evaluate", "Cannot find context with specified id");
      const expression = String(params["expression"]);
      const quiet = quietSettleAnswer(expression);
      if (quiet !== undefined) return quiet;
      return { result: { value: JSON.parse(JSON.stringify(vm.runInContext(expression, this.context))) as unknown } };
    });
    cdp.handlers.set("Input.dispatchMouseEvent", async (params) => {
      if (params["type"] === "mouseMoved") on.mouse?.();
      if (params["type"] === "mousePressed") on.press?.(Number(params["x"]), Number(params["y"]));
      return {};
    });
  }

  css(el: PageNode): Css {
    return this.declared(el.getAttribute("style") ?? "");
  }

  private declared(style: string): Css {
    const kept = this.styles.get(style);
    if (kept) return kept;
    const css: Css = {};
    this.styles.set(style, css);
    for (const part of style.split(";")) {
      const at = part.indexOf(":");
      if (at > 0) css[part.slice(0, at).trim().replace(/-(\w)/g, (_m, c: string) => c.toUpperCase())] = part.slice(at + 1).trim();
    }
    return css;
  }

  private inherited(el: PageNode, name: string): string | undefined {
    for (let at: PageNode | null = el; at; at = at.parentElement) {
      const value = this.css(at)[name];
      if (value !== undefined) return value;
    }
    return undefined;
  }

  private fixed(el: PageNode): boolean {
    for (let at: PageNode | null = el; at; at = at.parentElement) if (this.css(at)["position"] === "fixed") return true;
    return false;
  }

  private box(spec: string, el: PageNode) {
    const [left, y, width, height] = spec.split(",").map(Number) as [number, number, number, number];
    const top = this.fixed(el) ? y : y - this.scrollY;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  private rect(el: PageNode) {
    if (el === this.document.documentElement || el === this.document.body) return this.box(`0,0,${String(VIEW.width)},${String(this.pageHeight)}`, el);
    return this.box(el.getAttribute("data-b") ?? "0,0,0,0", el);
  }

  /** HTML 이 정한 대로: `for` 가 있으면 그 id 의 요소, 없으면 안의 첫 칸. */
  private control(el: PageNode): PageNode | null {
    if (el.tagName !== "LABEL") return null;
    const id = el.getAttribute("for");
    if (id !== null) return this.document.getElementById(id);
    // label 안만 찾는다. 문서 전체를 훑으면 `labels` 를 거쳐 읽기 한 번이 쌍 수의 세제곱이 된다(T-2133).
    return el.querySelector("input, button, select, textarea");
  }

  private hit(x: number, y: number): PageNode | null {
    if (x < 0 || y < 0 || x >= VIEW.width || y >= VIEW.height) return null;
    const holds = (el: PageNode) => {
      const r = this.rect(el);
      return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    };
    let top: PageNode = this.document.body;
    let layer = 0;
    for (const el of Array.from(this.document.querySelectorAll("body *"))) {
      const css = this.css(el);
      if (!holds(el) || css["clip"] !== undefined || this.inherited(el, "pointerEvents") === "none" || this.inherited(el, "visibility") === "hidden") continue;
      let gone = false;
      for (let at: PageNode | null = el; at; at = at.parentElement) {
        const own = this.css(at);
        if (own["display"] === "none" || (at !== el && own["overflowY"] !== undefined && !holds(at))) gone = true;
      }
      const z = Number(css["zIndex"] ?? 0);
      if (gone || z < layer) continue;
      top = el;
      layer = z;
    }
    return top;
  }
}
