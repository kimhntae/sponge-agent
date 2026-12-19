/**
 * 한 창의 JavaScript 대화상자를 언제·무엇으로 닫고 무엇을 남기나 (T-1990 design §5 W1~W13, spec PM-29). 창 기록(`BrowserWindows.attach`)을
 * 거쳐 본다. 가짜 페이지는 대화상자가 닫혀야 멈춘 명령에 답한다 — 명령이 끝난 뒤에야 닫는 구현은 통과하지 못한다.
 */
import { describe, expect, it } from "vitest";
import { BrowserWindows } from "../../../../src/adapters/tools/browser/browser-windows.js";
import { CANCEL_TIMEOUT_MS, DIALOGS_TOLD } from "../../../../src/adapters/tools/browser/page-dialogs.js";
import type { BrowserWindowKind } from "../../../../src/contracts/security/browser-grants.js";
import { CdpError, type CdpEvent } from "../../../../src/platform/browser/cdp.js";
import type { BrowserTab } from "../../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { flush } from "../../../helpers/fake-browser.js";

const TYPES = ["alert", "confirm", "prompt", "beforeunload"] as const;
const URL_P = "https://private.example/x";

type Answer = () => Promise<void>;

/** A window whose page opens dialogs; `answer` replaces how Chrome answers the close. */
async function windowOf(windows: BrowserWindows, sessionKey = "s1", kind: BrowserWindowKind = "anonymous") {
  const listeners: Array<(event: CdpEvent) => void> = [];
  const closes: Array<{ params: Record<string, unknown>; timeoutMs: number | undefined }> = [];
  const page = { answer: undefined as Answer | undefined, onClosed: undefined as (() => void) | undefined };
  let released: (() => void) | undefined;
  const emit = (method: string, params: Record<string, unknown>) => listeners.forEach((l) => l({ method, params }));
  const closed = () => {
    emit("Page.javascriptDialogClosed", { result: false, userInput: "" });
    released?.();
    page.onClosed?.();
  };
  const tab: BrowserTab = {
    projectId: "daily",
    sessionKey,
    window: kind,
    contextId: undefined,
    targetId: `T-${sessionKey}`,
    sessionId: `S-${sessionKey}`,
    send: async (method, params = {}, timeoutMs) => {
      if (method !== "Page.handleJavaScriptDialog") return {};
      closes.push({ params, timeoutMs });
      if (page.answer) await page.answer();
      closed();
      return {};
    },
    on: (listener) => {
      listeners.push(listener);
      return () => undefined;
    },
    withBlankTab: async () => {
      throw new Error("not used");
    },
    onNewTab: () => () => undefined,
  };
  const window = await windows.attach(tab, {
    resolve: async () => [],
    isAllowedHost: () => true,
    blockedNavigation: "stay",
    visit: { window: kind, run: "conversation" },
  });
  const open = (params: Record<string, unknown> = {}) => emit("Page.javascriptDialogOpening", { url: URL_P, message: "정말?", type: "confirm", ...params });
  /** A command that waits until the dialog it opened is closed. */
  const blocked = async (params?: Record<string, unknown>): Promise<string> => {
    const done = new Promise<void>((resolve) => (released = resolve));
    open(params);
    await done;
    return "done";
  };
  return { window, dialogs: window.dialogs, closes, page, open, closed, blocked };
}

const failing = (kind: "timeout" | "protocol", detail = "nope") => async () => {
  throw new CdpError(kind, "Page.handleJavaScriptDialog", detail);
};

describe("도구가 일하는 동안의 대화상자 (T-1990)", () => {
  it("W1 PM-29 네 종류 모두 두 창에서 취소로 닫히고 하던 일이 이어진다", async () => {
    for (const kind of ["anonymous", "logged-in"] as const) {
      for (const type of TYPES) {
        const w = await windowOf(new BrowserWindows(), "s1", kind);
        expect(await w.dialogs.during(() => w.blocked({ type, message: type })), `${kind} ${type}`).toBe("done");
        expect(w.closes.map((c) => c.params)).toEqual([{ accept: false }]);
        expect(w.dialogs.take()).toEqual({ dialogs: [{ url: URL_P, message: type, type }], more: 0 });
      }
    }
  });

  it("W2 읽을 수 없는 이벤트도 닫고 수에만 든다", async () => {
    const w = await windowOf(new BrowserWindows());
    await w.dialogs.during(() => w.blocked({ type: "new-kind" }));
    expect(w.closes).toHaveLength(1);
    expect(w.dialogs.count()).toBe(1);
    expect(w.dialogs.take()).toEqual({ dialogs: [], more: 1 });
  });

  it("W3 시작할 때 떠 있으면 일보다 먼저 닫는다", async () => {
    const w = await windowOf(new BrowserWindows());
    w.open();
    let closedBefore = -1;
    await w.dialogs.during(async () => void (closedBefore = w.closes.length));
    expect(closedBefore).toBe(1);
  });

  it("W4 일이 던져도 오류는 그대로이고 닫힌다 — 끝난 뒤 뜬 것은 다음 일이 닫는다", async () => {
    const w = await windowOf(new BrowserWindows());
    const boom = new Error("boom");
    await expect(
      w.dialogs.during(async () => {
        w.open();
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(w.closes).toHaveLength(1);
    expect(w.dialogs.count()).toBe(1);
    w.open();
    await flush();
    expect(w.closes).toHaveLength(1);
    await w.dialogs.during(async () => undefined);
    expect(w.closes).toHaveLength(2);
  });

  it("W5·W6 일하지 않을 때 뜬 것은 건드리지 않고, 사용자가 닫았으면 다음 일도 닫지 않는다", async () => {
    const w = await windowOf(new BrowserWindows());
    w.open();
    await flush();
    expect(w.closes).toHaveLength(0);
    w.closed();
    await w.dialogs.during(async () => undefined);
    expect(w.closes).toHaveLength(0);
    expect(w.dialogs.count()).toBe(0);
  });

  it("W7 다른 대화의 창에 뜬 것은 그 창의 일이 닫고 그 대화에만 적힌다", async () => {
    const windows = new BrowserWindows();
    const a = await windowOf(windows, "a");
    const b = await windowOf(windows, "b");
    await a.dialogs.during(async () => {
      b.open();
      await flush();
    });
    expect(b.closes).toHaveLength(0);
    await b.dialogs.during(async () => undefined);
    expect(b.closes).toHaveLength(1);
    expect([windows.dialogsOf("daily", "a")?.count(), windows.dialogsOf("daily", "b")?.count()]).toEqual([0, 1]);
  });

  it("W8 연달아 뜨면 하나씩 다 닫고, 닫는 답이 온 뒤에 끝난다", async () => {
    const w = await windowOf(new BrowserWindows());
    const waiting: Array<() => void> = [];
    w.page.answer = () => new Promise((resolve) => waiting.push(resolve));
    const rest = ["둘", "셋"];
    w.page.onClosed = () => {
      const next = rest.shift();
      if (next !== undefined) w.open({ message: next });
    };
    let ended = false;
    const work = w.dialogs
      .during(async () => {
        w.open({ message: "하나" });
        while (rest.length > 0 || waiting.length > 0) {
          await flush();
          if (rest.length === 0 && w.closes.length === 3) return;
          waiting.shift()?.();
        }
      })
      .then(() => (ended = true));
    while (w.closes.length < 3) await flush();
    await flush();
    expect(ended).toBe(false);
    waiting.shift()?.();
    await work;
    expect(w.closes).toHaveLength(3);
    expect(w.dialogs.take().dialogs.map((d) => d.message)).toEqual(["하나", "둘", "셋"]);
  });

  it("W12 닫을 때마다 새로 떠도 일이 끝나면 멈춘다", async () => {
    const w = await windowOf(new BrowserWindows());
    w.page.answer = () => new Promise((resolve) => setImmediate(resolve));
    w.page.onClosed = () => w.open({ type: "alert" });
    await expect(
      w.dialogs.during(async () => {
        w.open({ type: "alert" });
        while (w.closes.length < 12) await flush();
        throw new CdpError("timeout", "Input.dispatchMouseEvent", "no answer");
      }),
    ).rejects.toThrow("no answer");
    await flush();
    const after = w.closes.length;
    await flush();
    expect(w.closes).toHaveLength(after);
    expect(w.dialogs.count()).toBe(after);
    expect(w.dialogs.take().dialogs).toHaveLength(DIALOGS_TOLD);
  });
});

describe("닫지 못한 대화상자와 로그 (T-1990)", () => {
  it.each([["timeout"], ["protocol"]] as const)("W9·W13 %s 으로 못 닫으면 일의 결과는 그대로이고 다음 일이 다시 닫는다", async (kind) => {
    const logger = new InMemoryStructuredLogger();
    const w = await windowOf(new BrowserWindows(logger));
    w.page.answer = failing(kind);
    expect(
      await w.dialogs.during(async () => {
        w.open();
        return 7;
      }),
    ).toBe(7);
    expect(w.closes[0]!.timeoutMs).toBe(CANCEL_TIMEOUT_MS);
    expect(CANCEL_TIMEOUT_MS).toBe(5_000);
    expect([w.dialogs.count(), w.dialogs.stuck()]).toEqual([0, true]);
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(1);
    w.page.answer = undefined;
    await w.dialogs.during(async () => undefined);
    expect(w.closes).toHaveLength(2);
    expect([w.dialogs.count(), w.dialogs.stuck()]).toEqual([1, false]);
  });

  it("W13 못 닫은 것을 사용자가 닫으면 표시가 사라지고 다시 닫지 않는다", async () => {
    const w = await windowOf(new BrowserWindows());
    w.page.answer = failing("timeout");
    await w.dialogs.during(async () => w.open());
    w.closed();
    expect(w.dialogs.stuck()).toBe(false);
    await w.dialogs.during(async () => undefined);
    expect(w.closes).toHaveLength(1);
  });

  it("W10 로그에는 프로젝트와 종류만 남고 글과 주소는 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const w = await windowOf(new BrowserWindows(logger));
    await w.dialogs.during(() => w.blocked({ message: "SECRET-TEXT" }));
    w.page.answer = failing("timeout");
    await w.dialogs.during(async () => w.open({ message: "SECRET-TEXT" }));
    expect(logger.snapshot().map((e) => [e.level, e.event])).toEqual([
      ["info", "browser.dialog_cancelled"],
      ["warn", "browser.dialog_cancel_failed"],
    ]);
    expect(JSON.stringify(logger.snapshot())).toContain('"type":"confirm"');
    expect(JSON.stringify(logger.snapshot())).not.toMatch(/SECRET-TEXT|private\.example/);
  });

  it("W11 사용자가 먼저 닫았으면 알리지도 경고하지도 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const w = await windowOf(new BrowserWindows(logger));
    w.page.answer = failing("protocol", "No dialog is showing");
    await w.dialogs.during(async () => w.open());
    expect(logger.snapshot()).toEqual([]);
    expect([w.dialogs.count(), w.dialogs.stuck()]).toEqual([0, false]);
  });
});
