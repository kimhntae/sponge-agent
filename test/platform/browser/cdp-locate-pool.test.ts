/**
 * CDP 연결의 명령 장부 · Chrome 찾기 · 조종 포트 풀 (T-046 D1·D2·D13).
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import path from "node:path";
import { CdpError, createCdpConnection, type CdpSocket } from "../../../src/platform/browser/cdp.js";
import { chromeHostInput, locateChrome } from "../../../src/platform/browser/chrome-locate.js";
import { BrowserPortPool, isLoopbackPortFree, reserveLoopbackPorts } from "../../../src/platform/browser/port-pool.js";

function fakeSocket() {
  const frames: string[] = [];
  let onMessage: (text: string) => void = () => undefined;
  let onClose: () => void = () => undefined;
  const socket: CdpSocket = {
    send: (text) => frames.push(text),
    onMessage: (listener) => {
      onMessage = listener;
    },
    onClose: (listener) => {
      onClose = listener;
    },
    close: () => onClose(),
  };
  return { socket, frames, receive: (value: unknown) => onMessage(JSON.stringify(value)), drop: () => onClose() };
}

describe("createCdpConnection", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("번호로 답을 맞추고 sessionId 를 싣는다", async () => {
    const { socket, frames, receive } = fakeSocket();
    const cdp = createCdpConnection(socket);
    const answer = cdp.send("Page.navigate", { url: "https://a.com/" }, { sessionId: "S" });
    const sent = JSON.parse(frames[0]!);
    expect(sent).toMatchObject({ method: "Page.navigate", sessionId: "S", params: { url: "https://a.com/" } });
    receive({ id: sent.id, result: { frameId: "F" } });
    expect(await answer).toEqual({ frameId: "F" });
  });

  it("프로토콜 오류는 protocol, 무응답은 timeout, 끊기면 대기 중 명령이 closed", async () => {
    vi.useFakeTimers();
    const { socket, frames, receive, drop } = fakeSocket();
    const cdp = createCdpConnection(socket, { timeoutMs: 1_000 });
    const bad = cdp.send("DOM.foo");
    receive({ id: JSON.parse(frames[0]!).id, error: { message: "not found" } });
    await expect(bad).rejects.toMatchObject({ kind: "protocol" });
    const slow = cdp.send("Input.dispatchMouseEvent");
    vi.advanceTimersByTime(1_000);
    await expect(slow).rejects.toMatchObject({ kind: "timeout" });
    const pending = cdp.send("Page.reload");
    drop();
    await expect(pending).rejects.toBeInstanceOf(CdpError);
    await expect(cdp.send("Page.reload")).rejects.toMatchObject({ kind: "closed" });
    expect(cdp.isClosed()).toBe(true);
  });

  it("이벤트는 듣는 쪽에 sessionId 와 함께 간다", () => {
    const { socket, receive } = fakeSocket();
    const cdp = createCdpConnection(socket);
    const events: unknown[] = [];
    cdp.on((event) => events.push(event));
    receive({ method: "Fetch.requestPaused", params: { requestId: "1" }, sessionId: "S" });
    expect(events).toEqual([{ method: "Fetch.requestPaused", params: { requestId: "1" }, sessionId: "S" }]);
  });
});

describe("chromeHostInput (T-1536)", () => {
  const read = (env: Record<string, string | undefined>) => chromeHostInput({ platform: "linux", homeDir: "/h", env });
  const searchPath = ["/a", "/b"].join(path.delimiter);

  it("CH-1·CH-6 넘긴 env 의 PATH 를 나누고 DISPLAY 를 읽는다 — process.env 는 보지 않는다", () => {
    vi.stubEnv("PATH", "/elsewhere");
    try {
      expect(read({ PATH: searchPath, DISPLAY: ":0" })).toEqual({ platform: "linux", homeDir: "/h", pathDirs: ["/a", "/b"], hasDisplay: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("CH-2 PATH 가 없으면 찾을 실행 파일 폴더가 없고 화면도 없다", () => {
    const input = read({});
    expect(input.pathDirs.filter((dir) => dir !== "")).toEqual([]);
    expect(input.hasDisplay).toBe(false);
  });

  it.each([
    ["CH-3 둘 다 빈 문자열", { DISPLAY: "", WAYLAND_DISPLAY: "" }, false],
    ["CH-4 WAYLAND_DISPLAY 만", { WAYLAND_DISPLAY: "wayland-0" }, true],
    ["CH-5 DISPLAY 만", { DISPLAY: ":1" }, true],
  ])("%s", (_name, env, hasDisplay) => {
    expect(read(env).hasDisplay).toBe(hasDisplay);
  });
});

describe("locateChrome (D13)", () => {
  const has = (...files: string[]) => (file: string) => files.includes(file);

  it("맥은 /Applications 다음 ~/Applications", () => {
    expect(
      locateChrome({ platform: "darwin", homeDir: "/Users/me", pathDirs: [], hasDisplay: false, isExecutable: has("/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome") }),
    ).toEqual({ ok: true, chromePath: "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
    expect(locateChrome({ platform: "darwin", homeDir: "/Users/me", pathDirs: [], hasDisplay: true, isExecutable: has() })).toEqual({ ok: false, reason: "no-chrome" });
  });

  it("Linux 는 화면이 없으면 no-display, 있으면 PATH 에서 찾는다", () => {
    const isExecutable = has("/usr/bin/chromium");
    expect(locateChrome({ platform: "linux", homeDir: "/h", pathDirs: ["/usr/bin"], hasDisplay: false, isExecutable })).toEqual({ ok: false, reason: "no-display" });
    expect(locateChrome({ platform: "linux", homeDir: "/h", pathDirs: ["/usr/local/bin", "/usr/bin"], hasDisplay: true, isExecutable })).toEqual({ ok: true, chromePath: "/usr/bin/chromium" });
  });

  it("PM-35 L1 PATH 의 상대·빈 항목은 건너뛴다 — 그것뿐이면 no-chrome", () => {
    const isExecutable = (file: string) => path.basename(file) === "chromium";
    const linux = { platform: "linux", homeDir: "/h", hasDisplay: true, isExecutable } as const;
    expect(locateChrome({ ...linux, pathDirs: ["", ".", "rel/bin", "/usr/bin"] })).toEqual({ ok: true, chromePath: "/usr/bin/chromium" });
    expect(locateChrome({ ...linux, pathDirs: [".", "rel/bin"] })).toEqual({ ok: false, reason: "no-chrome" });
  });

  it("그 밖의 OS 는 unsupported-platform", () => {
    expect(locateChrome({ platform: "win32", homeDir: "C:/", pathDirs: [], hasDisplay: true, isExecutable: has() })).toEqual({ ok: false, reason: "unsupported-platform" });
  });
});

describe("BrowserPortPool (D2)", () => {
  it("칸은 주인마다 하나, 다 차면 null, 돌려주면 다시 쓴다", () => {
    const pool = new BrowserPortPool([1, 2]);
    expect(pool.take("a")).toBe(1);
    expect(pool.take("a")).toBe(1);
    expect(pool.take("b")).toBe(2);
    expect(pool.take("c")).toBeNull();
    pool.release("a");
    expect(pool.take("c")).toBe(1);
  });

  it("OS 에 받은 포트는 서로 다르고 지금 비어 있다", async () => {
    const ports = await reserveLoopbackPorts(4);
    expect(new Set(ports).size).toBe(4);
    for (const port of ports) expect(await isLoopbackPortFree(port)).toBe(true);
  });
});
