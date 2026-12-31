/**
 * T-1568 — CLI 창의 조립(`assembleCliRepl`)을 불러서 본다. 연결하지 않은 실제 `WsReplClient` 와 모든 메서드를 기록하는
 * 렌더러 대역을 넘긴다. 예전에는 `entrypoints/cli/index.ts` 를 소스 글자로 봤다(CL-19·IX-2·3·F-11·P-7·L-20·T-A60) —
 * 진입점이 import 하면 곧 Gateway 에 붙어 부를 수 없었기 때문이다. 실제 Gateway 와 함께 도는 배선은
 * `test/e2e/cli-repl-assembly.e2e.test.ts` 가 본다.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assembleCliRepl, createWindowKey, type CliRendererHandlers } from "../../../src/entrypoints/cli/repl-assembly.js";
import { WsReplClient } from "../../../src/adapters/channels/cli/ws-repl-client.js";
import type { SelectedCliRenderer } from "../../../src/adapters/channels/cli/ink-renderer.js";
import { commandText } from "../../../src/entrypoints/cli/command-text.js";
import { cliText } from "../../../src/adapters/channels/cli/cli-text.js";
import { CLI_WINDOW_KEY_PREFIX } from "../../../src/contracts/gateway/admin-params.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { Locale } from "../../../src/contracts/config/locale.js";
import type { SessionInitResult } from "../../../src/contracts/gateway/payloads.js";
import { png } from "../../helpers/photo-bytes.js";

const HOME = "/home/u";

type Recorder = Record<string, ReturnType<typeof vi.fn>>;

/** Every property read is a recording function, so the assembly sees a renderer with every optional method. */
function recordingRenderer(): { renderer: SelectedCliRenderer; fns: Recorder } {
  const fns: Recorder = {};
  const renderer = new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== "string" || prop === "then") return undefined;
      fns[prop] ??= vi.fn();
      return fns[prop];
    },
  });
  return { renderer: renderer as SelectedCliRenderer, fns };
}

function setup(locale: Locale = "ko") {
  const client = new WsReplClient({ locale, windowKey: createWindowKey() });
  const { renderer, fns } = recordingRenderer();
  let handlers: CliRendererHandlers | undefined;
  const exit = vi.fn();
  const repl = assembleCliRepl({
    client,
    createRenderer: (given) => {
      handlers = given;
      return renderer;
    },
    locale,
    logger: new InMemoryStructuredLogger(),
    cwd: () => "/work/here",
    homeDir: HOME,
    platform: "linux",
    columns: () => 80,
    exit,
  });
  return { repl, client, fns, handlers: handlers!, exit };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("assembleCliRepl — WS 콜백을 렌더러에 잇는다", () => {
  // F-11 (every same-name client callback reaches the renderer) needs the client's callback names from its
  // source, so it lives in `test/tooling/entrypoints/cli-callback-wiring.test.ts` (T-1599: only tooling reads src/).

  it("CL-19 클라이언트의 onConnectionLost 는 렌더러의 onConnectionLost 를 부르고 창을 닫지 않는다", () => {
    const { repl, fns, exit } = setup();
    repl.callbacks.onConnectionLost?.();
    expect(fns["onConnectionLost"]).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("P-7 알림은 발신자가 준 색과 대응 줄을 그대로 넘기고, 색이 없으면 경고다", () => {
    const { repl, fns } = setup();
    repl.callbacks.onNotice?.("kind", "안내", { severity: "info", toolResultText: "결과 줄" });
    repl.callbacks.onNotice?.("kind", "결정");
    expect(fns["showSystemMessage"]!.mock.calls).toEqual([
      ["안내", "info", "결과 줄"],
      ["결정", "warning", undefined],
    ]);
  });

  it("T-2428 W1 답 뒤의 알림 표시는 네 번째 인자로 넘어간다", () => {
    const { repl, fns } = setup();
    repl.callbacks.onNotice?.("kind", "안내", { severity: "info", afterAnswer: true });
    expect(fns["showSystemMessage"]!.mock.calls).toEqual([["안내", "info", undefined, true]]);
  });
});

describe("assembleCliRepl — 재연결 때만 세션에 다시 붙는다 (T-1242)", () => {
  function stubbed(key: string | undefined, init: () => Promise<SessionInitResult>) {
    const t = setup();
    vi.spyOn(t.client, "currentSessionKey").mockReturnValue(key);
    const sessionInit = vi.spyOn(t.client, "sessionInit").mockImplementation(init);
    vi.spyOn(t.client, "fetchModels").mockImplementation(() => undefined);
    return { ...t, sessionInit };
  }

  it("IX-2·3 첫 연결(대화 키 없음)의 onConnected 는 session.init 을 보내지 않는다", () => {
    const t = stubbed(undefined, () => Promise.resolve({ sessionKey: "k", bypass: false }));
    t.repl.callbacks.onConnected({});
    expect(t.sessionInit).not.toHaveBeenCalled();
  });

  it("IX-2·3 재연결(대화 키 있음)은 그 키로 다시 붙고 답을 화면에 적용한다", async () => {
    const t = stubbed("project:a:cli:main", () => Promise.resolve({ sessionKey: "project:a:cli:main", bypass: true }));
    t.repl.callbacks.onConnected({});
    expect(t.sessionInit).toHaveBeenCalledWith("/work/here", "project:a:cli:main");
    await vi.waitFor(() => expect(t.fns["setBypass"]).toHaveBeenCalledWith(true));
  });

  it("IX-2·3 재연결의 session.init 이 거부되면 경고 한 줄을 화면에 낸다", async () => {
    const t = stubbed("project:a:cli:main", () => Promise.reject(new Error("refused")));
    t.repl.callbacks.onConnected({});
    await vi.waitFor(() => expect(t.fns["showSystemMessage"]).toHaveBeenCalledTimes(1));
    expect(t.fns["showSystemMessage"]!.mock.calls[0]![1]).toBe("warning");
  });
});

describe("assembleCliRepl — session.init 적용", () => {
  it("L-20 적용 문구는 정한 언어다 — bypass 를 못 읽음·작업 폴더 변경", () => {
    for (const locale of ["ko", "en"] as const) {
      const { repl, fns } = setup(locale);
      repl.applySessionInit({ sessionKey: "k", workspaceDir: `${HOME}/a` });
      repl.applySessionInit({ sessionKey: "k", bypass: false, workspaceDir: `${HOME}/b` });
      const lines = fns["showSystemMessage"]!.mock.calls.map((call) => call[0]);
      expect(lines, locale).toEqual([cliText(locale).bypassUnreadable, cliText(locale).workspaceDir("~/b")]);
    }
  });

  it("T-A60 작업 폴더는 응답의 workspaceDir 에서 온다 — 첫 값은 배너(홈 아래면 ~), 바뀐 값은 한 줄", () => {
    const { repl, fns } = setup();
    repl.applySessionInit({ sessionKey: "k", bypass: false, workspaceDir: `${HOME}/proj` });
    repl.applySessionInit({ sessionKey: "k", bypass: false, workspaceDir: "/srv/x" });
    expect(fns["setWorkspaceDir"]!.mock.calls).toEqual([["~/proj"], ["/srv/x"]]);
    expect(fns["showSystemMessage"]!.mock.calls.map((call) => call[0])).toEqual([cliText("ko").workspaceDir("/srv/x")]);
  });

  it("T-1213 bypass 표시는 응답 값을 따르고, /clear 확인(onSessionReset)과 다른 창의 /clear 는 끈다", () => {
    const { repl, fns } = setup();
    repl.applySessionInit({ sessionKey: "k", bypass: true });
    repl.applySessionInit({ sessionKey: "k2", bypass: false });
    repl.callbacks.onSessionReset?.();
    expect(fns["setBypass"]!.mock.calls).toEqual([[true], [false], [false]]);
    repl.callbacks.onSessionSwitched?.("cleared", [], 0);
    expect(fns["clearSession"]).toHaveBeenCalledWith("elsewhere", { bypassOn: false });
  });
});

describe("assembleCliRepl — 새 버전 sponge 에서 쓴 줄 (T-1752)", () => {
  const LINE = { role: "user" as const, text: "지난 말", runId: "r0" };
  // The renderer's mocks are made on first use, so a screen that showed no system line has none.
  const shownLines = (fns: Record<string, { mock: { calls: unknown[][] } } | undefined>): unknown[] =>
    fns["showSystemMessage"]?.mock.calls.map((call) => call[0]) ?? [];

  it("T-1752 NL-21 다른 창 전환 — 복원 → '다른 창에서 옮김' 줄 → 더 새 줄 안내, 0 이면 안내 없음", () => {
    const { repl, fns } = setup();
    repl.callbacks.onSessionSwitched?.("resumed", [LINE], 1);
    expect(fns["restoreSession"]).toHaveBeenCalledTimes(1);
    expect(shownLines(fns)).toEqual([cliText("ko").repl.sessionResumedElsewhere, "새 버전 sponge 에서 쓴 줄 1개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다. 이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다."]);

    const zero = setup();
    zero.repl.callbacks.onSessionSwitched?.("resumed", [LINE], 0);
    expect(shownLines(zero.fns)).toEqual([cliText("ko").repl.sessionResumedElsewhere]);
  });

  it("T-1752 NL-23 새 창·전환 — 복원 뒤 안내 한 줄(4), 기록이 비어도 수가 있으면 나오고 0 이면 없음", () => {
    const { repl, fns } = setup();
    repl.callbacks.onRecentConversation?.([LINE], 4);
    expect(fns["restoreSession"]).toHaveBeenCalledTimes(1);
    expect(shownLines(fns)).toEqual(["새 버전 sponge 에서 쓴 줄 4개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다. 이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다."]);

    const empty = setup();
    empty.repl.callbacks.onRecentConversation?.([], 2);
    expect(shownLines(empty.fns)).toEqual(["새 버전 sponge 에서 쓴 줄 2개는 이 버전에서 보이지 않습니다 — 새 버전으로 올리면 다시 보입니다. 이 버전에서 대화가 압축되면 그 줄은 새 버전에서도 대화에 돌아오지 않습니다."]);

    const zero = setup();
    zero.repl.callbacks.onRecentConversation?.([LINE], 0);
    expect(shownLines(zero.fns)).toEqual([]);
  });
});

describe("assembleCliRepl — 지난 대화를 화면에 넘기는 까닭 (T-2190)", () => {
  it.each(["join", "switch"] as const)("K3 클라이언트가 말한 까닭(%s)이 화면에 그대로 간다 — 지난 줄이 있을 때도 없을 때도", (why) => {
    const t = setup();
    vi.spyOn(t.client, "conversationChange").mockReturnValue(why);
    t.repl.callbacks.onRecentConversation?.([{ role: "user", text: "지난 말", runId: "r0" }], 0);
    t.repl.callbacks.onRecentConversation?.([], 2);
    expect(t.fns["restoreSession"]!.mock.calls.map((call) => call[1])).toEqual([why]);
    expect(t.fns["clearSession"]!.mock.calls.map((call) => call[0])).toEqual([why]);
  });
});

describe("assembleCliRepl — 렌더러 입력과 종료", () => {
  it("입력 콜백은 클라이언트와 명령 핸들러로 닿는다", () => {
    const t = setup();
    vi.spyOn(t.client, "currentSessionKey").mockReturnValue("project:a:cli:main");
    const request = vi.spyOn(t.client, "projectRequest").mockImplementation(() => new Promise(() => undefined));
    const abort = vi.spyOn(t.client, "abort").mockImplementation(() => undefined);
    const compact = vi.spyOn(t.client, "compact").mockImplementation(() => undefined);
    const reset = vi.spyOn(t.client, "resetSession").mockImplementation(() => undefined);
    const fetchModels = vi.spyOn(t.client, "fetchModels").mockImplementation(() => undefined);
    const setModel = vi.spyOn(t.client, "setModel").mockImplementation(() => undefined);

    t.handlers.onAbort();
    t.handlers.onCompact?.();
    t.handlers.onResetSession?.();
    t.handlers.onFetchModels();
    t.handlers.onSetModel("p");
    expect(abort).toHaveBeenCalledWith("project:a:cli:main");
    expect(compact).toHaveBeenCalledWith("project:a:cli:main");
    expect(reset).toHaveBeenCalledWith("project:a:cli:main");
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(setModel).toHaveBeenCalledWith("p");

    const commands: Array<[string, () => void]> = [
      ["project", () => t.handlers.onProjectCommand?.("list")],
      ["bypass", () => t.handlers.onBypassCommand?.("")],
      ["grants", () => t.handlers.onGrantsCommand?.("")],
      ["usage", () => t.handlers.onUsageCommand?.()],
      ["skills", () => t.handlers.onSkillCommand?.("")],
      ["structure", () => t.handlers.onStructureCommand?.("")],
    ];
    const silent = commands.filter(([, run]) => {
      const before = request.mock.calls.length;
      run();
      return request.mock.calls.length === before;
    }).map(([name]) => name);
    expect(silent).toEqual([]);
  });

  it("종료 — 렌더러의 onExit·클라이언트의 onClose·shutdown 은 각각 화면을 멈추고 exit(0)", async () => {
    for (const close of [
      (t: ReturnType<typeof setup>) => t.handlers.onExit(),
      (t: ReturnType<typeof setup>) => t.repl.callbacks.onClose(),
      (t: ReturnType<typeof setup>) => void t.repl.shutdown(),
    ]) {
      const t = setup();
      close(t);
      await vi.waitFor(() => expect(t.exit).toHaveBeenCalledWith(0));
      expect(t.exit).toHaveBeenCalledTimes(1);
      expect(t.fns["stop"]).toHaveBeenCalledTimes(1);
    }
  });
});

describe("assembleCliRepl — 사진 첨부 (T-2395)", () => {
  it("AS1 렌더러가 받은 읽기 함수는 주입한 homeDir 로 ~/ 를 푼다", () => {
    const home = mkdtempSync(join(tmpdir(), "sponge-as1-"));
    writeFileSync(join(home, "a.png"), png("as1"));
    let handlers: CliRendererHandlers | undefined;
    assembleCliRepl({
      client: new WsReplClient({ locale: "ko", windowKey: createWindowKey() }),
      createRenderer: (given) => {
        handlers = given;
        return recordingRenderer().renderer;
      },
      locale: "ko",
      logger: new InMemoryStructuredLogger(),
      cwd: () => home,
      homeDir: home,
      platform: "linux",
      columns: () => 80,
      exit: vi.fn(),
    });
    expect(handlers!.readDroppedPictures?.("~/a.png", 0)?.attached.map((a) => a.name)).toEqual(["a.png"]);
    rmSync(home, { recursive: true, force: true });
  });
});

describe("assembleCliRepl — 보내지 못한 /skills new (T-2390)", () => {
  const requested = commandText("ko").skills.draftRequested("my-skill");
  const shownLines = (fns: Recorder): unknown[] => (fns["showSystemMessage"]?.mock.calls ?? []).map((call) => call[0]);

  it("K7 연결 전이면 바로 못 보냈다고 알리고 요청했다는 줄이 없다", () => {
    const { handlers, fns } = setup();
    const onNotSent = vi.fn();
    handlers.onSkillCommand?.("new my-skill", onNotSent);
    expect(onNotSent).toHaveBeenCalledTimes(1);
    expect(shownLines(fns)).not.toContain(requested);
  });

  it("K8 보냈으면 요청했다는 줄이 하나 뜨고 못 보냈다고 알리지 않는다", () => {
    const { client, handlers, fns } = setup();
    const request = vi.spyOn(client, "requestSkillNew").mockReturnValue(true);
    const onNotSent = vi.fn();
    handlers.onSkillCommand?.("new my-skill", onNotSent);
    expect(request.mock.calls[0]?.[0]).toBe("my-skill");
    expect(onNotSent).not.toHaveBeenCalled();
    expect(shownLines(fns).filter((line) => line === requested)).toHaveLength(1);
  });
});

describe("createWindowKey (T-422)", () => {
  it("T-422 창 키는 창마다 다르고 CLI 창 접두사로 시작한다", () => {
    const a = createWindowKey();
    const b = createWindowKey();
    expect(a).not.toBe(b);
    expect(a.startsWith(CLI_WINDOW_KEY_PREFIX)).toBe(true);
    expect(b.startsWith(CLI_WINDOW_KEY_PREFIX)).toBe(true);
  });
});
