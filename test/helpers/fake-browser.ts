/**
 * 가짜 CDP 연결·가짜 시계·가짜 fleet 의존성 — 브라우저 fleet·도구 테스트가 Chrome 없이 명령 열과 시간 규칙을 본다 (T-046).
 */
import { CdpError, type CdpConnection, type CdpEvent, type CdpSendOptions } from "../../src/platform/browser/cdp.js";
import type { BrowserClock, BrowserFleetDeps, ChromePidRecord, ChromeProcess } from "../../src/platform/browser/fleet.js";
import { BrowserPortPool } from "../../src/platform/browser/port-pool.js";
import { SETTLE_PROBE_SCRIPT, WATCH_SCRIPT } from "../../src/adapters/tools/browser/page-scripts.js";

export type SentCommand = { method: string; params: Record<string, unknown>; sessionId?: string; at: number };

type Handler = (params: Record<string, unknown>, sessionId: string | undefined) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** 수동 시계 — `advance` 가 만기된 타이머를 순서대로 부르고 그 사이 대기 중인 Promise 를 흘려보낸다. */
export class FakeClock implements BrowserClock {
  private current = 0;
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private nextId = 0;

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): () => void {
    const id = ++this.nextId;
    this.timers.push({ at: this.current + ms, fn, id });
    return () => {
      this.timers = this.timers.filter((t) => t.id !== id);
    };
  }

  pending(): number {
    return this.timers.length;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    for (;;) {
      await flush();
      const due = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.current = due.at;
      due.fn();
    }
    this.current = target;
    await flush();
  }
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

let contextSeq = 0;
/** Pages opened in the profile's default context (logged-in and login windows) get their own numbers. */
let defaultTargetSeq = 0;

/** 명령을 기록하고 기본 답을 주는 가짜 CDP. `handlers` 로 메서드별 답을 바꾼다. */
export class FakeCdp implements CdpConnection {
  readonly sent: SentCommand[] = [];
  readonly handlers = new Map<string, Handler>();
  private listeners = new Set<(event: CdpEvent) => void>();
  private isDone = false;
  private markClosed!: () => void;
  readonly closed = new Promise<void>((resolve) => {
    this.markClosed = resolve;
  });

  constructor(private readonly clock?: { now(): number }) {}

  async send(method: string, params: Record<string, unknown> = {}, options: CdpSendOptions = {}): Promise<Record<string, unknown>> {
    if (this.isDone) throw new CdpError("closed", method, "connection closed");
    this.sent.push({ method, params, ...(options.sessionId ? { sessionId: options.sessionId } : {}), at: this.clock?.now() ?? 0 });
    const handler = this.handlers.get(method);
    if (handler) return handler(params, options.sessionId);
    switch (method) {
      case "Target.createBrowserContext":
        return { browserContextId: `ctx-${String(++contextSeq)}` };
      case "Target.createTarget":
        return params["browserContextId"] === undefined
          ? { targetId: `target-default-${String(++defaultTargetSeq)}` }
          : { targetId: `target-${String(contextSeq)}` };
      case "Target.attachToTarget":
        return { sessionId: `session-${String(params["targetId"])}` };
      // 누르기 직전 확인(T-1989)의 기본 답: 스크롤 없는 화면에서 그 점은 본문 프레임의 보통 요소다.
      case "Page.getLayoutMetrics":
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1200, clientHeight: 800 } };
      case "DOM.getNodeForLocation":
        return { backendNodeId: 1, frameId: (options.sessionId ?? "").replace(/^session-/, "") };
      case "DOM.describeNode":
        return { node: { nodeName: "BUTTON" } };
      case "Browser.close":
        this.close();
        throw new CdpError("closed", method, "connection closed");
      default:
        return {};
    }
  }

  on(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: CdpEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  close(): void {
    if (this.isDone) return;
    this.isDone = true;
    this.markClosed();
  }

  isClosed(): boolean {
    return this.isDone;
  }

  methods(): string[] {
    return this.sent.map((c) => c.method);
  }
}

export class FakeChrome implements ChromeProcess {
  private resolveExit!: () => void;
  readonly exited = new Promise<void>((resolve) => {
    this.resolveExit = resolve;
  });
  killed = 0;
  constructor(readonly pid: number) {}
  kill(): void {
    this.killed += 1;
    this.resolveExit();
  }
  exit(): void {
    this.resolveExit();
  }
}

/** fleet 의존성 전부를 가짜로. 시작된 Chrome·CDP·인자를 기록한다. */
export function fakeFleetDeps(over: Partial<BrowserFleetDeps> = {}, onLaunch?: (cdp: FakeCdp) => void) {
  const clock = new FakeClock();
  const launched: Array<{ chrome: FakeChrome; args: readonly string[]; cdp: FakeCdp }> = [];
  const pidFiles = new Map<string, ChromePidRecord | "corrupt">();
  const killedPids: number[] = [];
  /** Profile folders the fleet removed, in order. */
  const removedProfiles: string[] = [];
  let nextPid = 1000;
  const deps: BrowserFleetDeps = {
    availability: { ok: true, chromePath: "/chrome" },
    pool: new BrowserPortPool([9301, 9302, 9303, 9304]),
    paths: (projectId) => ({ profileDir: `/state/${projectId}/browser/profile`, pidFile: `/state/${projectId}/browser/chrome.pid` }),
    launch: (_path, args) => {
      const chrome = new FakeChrome(++nextPid);
      const cdp = new FakeCdp(clock);
      // A real Chrome exits on Browser.close and the socket drops with it.
      cdp.handlers.set("Browser.close", async () => {
        chrome.exit();
        cdp.close();
        throw new CdpError("closed", "Browser.close", "connection closed");
      });
      onLaunch?.(cdp);
      launched.push({ chrome, args, cdp });
      return chrome;
    },
    isPortFree: async () => true,
    discover: async (port) => `ws://127.0.0.1:${String(port)}/devtools/browser/x`,
    connect: async () => {
      const last = launched[launched.length - 1];
      if (!last) throw new Error("no chrome");
      return last.cdp;
    },
    pidFiles: {
      write: (file, record) => pidFiles.set(file, record),
      read: (file) => pidFiles.get(file),
      remove: (file) => pidFiles.delete(file),
    },
    removeProfile: (profileDir) => {
      removedProfiles.push(profileDir);
      return { ok: true };
    },
    processes: { alive: () => false, command: () => undefined, kill: (pid) => killedPids.push(pid) },
    clock,
    ...over,
  };
  return { deps, clock, launched, pidFiles, killedPids, removedProfiles };
}

/**
 * 누른 뒤 잠잠함 대기의 두 고정 식(T-1867)에 "곧바로 잠잠" 답을 준다 — 관찰 시작은 `{ ok: true }`, 물음은 0.5초 동안 변화 없음.
 * 누르기 결과의 다른 부분을 보는 가짜 CDP 가 Runtime.evaluate 처리 맨 앞에서 부른다. 그 밖의 식이면 `undefined`.
 */
export function quietSettleAnswer(expression: string): Record<string, unknown> | undefined {
  if (expression.startsWith(WATCH_SCRIPT)) return { result: { value: { ok: true } } };
  if (expression.startsWith(SETTLE_PROBE_SCRIPT)) return { result: { value: { sinceStartMs: 500, sinceLastMs: 500, changes: 0 } } };
  return undefined;
}

/** 포커스 물음의 답 — 설명한 그 칸이 포커스를 쥐고 있다 (T-2003). 로그인한 창의 치기를 지나가야 하는 가짜 CDP 가 쓴다. */
export function focusOn(element: Record<string, unknown>): Record<string, unknown> {
  const { tag, inputType, role, fieldName = "" } = element;
  return { ok: true, holder: { place: "chosen", tag, ...(inputType === undefined ? {} : { inputType }), ...(role === undefined ? {} : { role }), name: fieldName, by: { tag, label: fieldName } } };
}
