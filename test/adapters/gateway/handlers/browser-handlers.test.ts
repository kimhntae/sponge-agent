/**
 * `browser.login`·`browser.clear` RPC (명세 PM-27·PM-28, T-1471 §5 R-12·R-13·R-14).
 *
 * 프로젝트는 세션 키에서만 풀고, 소유자의 CLI 세션 키만 받는다. 거부는 서비스 문장을 단 게이트웨이 오류다.
 */
import { describe, expect, it } from "vitest";
import { buildBrowserHandlers } from "../../../../src/adapters/gateway/handlers/browser-handlers.js";
import { buildGatewayMethodHandlers } from "../../../../src/adapters/gateway/method-handlers.js";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import type { BrowserLoginPort } from "../../../../src/contracts/browser/login-port.js";
import type { BrowserVisitLogReader, VisitLine } from "../../../../src/contracts/browser/visit-log.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { noopRemoval } from "../../../helpers/project-removal.js";

const T = ownerCommandText("ko");
const CLI_A = "project:alpha:cli:main";
const VISIT: VisitLine = {
  v: 2,
  at: "2026-11-25T01:02:03.000Z",
  sessionKey: CLI_A,
  window: "anonymous",
  run: "conversation",
  address: "ex.com/p",
  outcome: "opened",
};

type Opened = Awaited<ReturnType<BrowserLoginPort["openLogin"]>>;
type Cleared = Awaited<ReturnType<BrowserLoginPort["clearLogin"]>>;

function makePort(opened: Opened = { ok: true, host: "nid.naver.com" }, cleared: Cleared = { ok: true }) {
  const calls: unknown[][] = [];
  const port: BrowserLoginPort = {
    openLogin: async (projectId, url) => (calls.push(["open", projectId, url]), opened),
    clearLogin: async (projectId) => (calls.push(["clear", projectId]), cleared),
  };
  return { port, calls };
}

function makeService(port: BrowserLoginPort | undefined) {
  return new OwnerCommandService({
    locale: "ko",
    removeProject: noopRemoval,
    ...(port ? { browserLogin: port } : {}),
    getSessionChannelType: (key) => (key.includes(":telegram:") ? "telegram" : "cli"),
  });
}

function build(fake = makePort()) {
  return { handlers: buildBrowserHandlers({ ownerCommands: makeService(fake.port) }), calls: fake.calls };
}

describe("browser-handlers", () => {
  it("세 메서드만 등록한다 (T-1501 에서 browser.history 추가)", () => {
    expect(Object.keys(build().handlers).sort()).toEqual(["browser.clear", "browser.history", "browser.login"]);
  });

  it("R-01 browser.history 는 세션 키의 프로젝트 기록만 서비스 글 그대로 돌려준다 (T-1501)", async () => {
    const asked: unknown[][] = [];
    const visits: BrowserVisitLogReader = {
      recent: (projectId, limit) => (asked.push([projectId, limit]), projectId === "alpha" ? [VISIT] : []),
    };
    const service = new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      browserLogin: makePort().port,
      browserVisits: visits,
      getSessionChannelType: () => "cli",
    });
    const { handlers } = { handlers: buildBrowserHandlers({ ownerCommands: service }) };
    const answer = (await handlers["browser.history"]!({ sessionKey: CLI_A }, {} as never)) as { text: string };
    expect(asked).toEqual([["alpha", 30]]);
    expect(answer.text).toContain("ex.com/p");
    expect(answer.text).toBe((await service.browserHistory({ source: "gateway-connection" }, CLI_A)).text);
  });

  it("R-02 browser.history 도 telegram·cron·subagent 세션 키는 FORBIDDEN, 기록을 읽지 않는다 (T-1501)", async () => {
    let reads = 0;
    const service = new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      browserLogin: makePort().port,
      browserVisits: { recent: () => (reads++, []) },
      getSessionChannelType: (key) => (key.includes(":telegram:") ? "telegram" : "cli"),
    });
    const handlers = buildBrowserHandlers({ ownerCommands: service });
    for (const sessionKey of ["project:alpha:telegram:dm:1", "project:alpha:cron:job-1", "project:alpha:subagent:child"]) {
      await expect(handlers["browser.history"]!({ sessionKey }, {} as never)).rejects.toMatchObject({ gatewayError: { code: "FORBIDDEN" } });
    }
    await expect(handlers["browser.history"]!({}, {} as never)).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    expect(reads).toBe(0);
  });

  it("PM-27 browser.login 은 세션 키의 프로젝트로 포트를 부르고 {host, text} 를 돌려준다", async () => {
    const { handlers, calls } = build();
    await expect(handlers["browser.login"]!({ sessionKey: CLI_A, url: "  https://nid.naver.com/  " }, {} as never)).resolves.toEqual({
      host: "nid.naver.com",
      text: T.browser.loginOpened("nid.naver.com"),
    });
    expect(calls).toEqual([["open", "alpha", "https://nid.naver.com/"]]);
  });

  it("PM-27 browser.clear 는 세션 키의 프로젝트로 포트를 부르고 text 를 돌려준다", async () => {
    const { handlers, calls } = build();
    await expect(handlers["browser.clear"]!({ sessionKey: CLI_A }, {} as never)).resolves.toEqual({ text: T.browser.cleared });
    expect(calls).toEqual([["clear", "alpha"]]);
  });

  it("projectId 를 얹어도 프로젝트는 키에서만 풀린다", async () => {
    const { handlers, calls } = build();
    await handlers["browser.login"]!({ sessionKey: CLI_A, url: "https://a.com", projectId: "beta" }, {} as never);
    await handlers["browser.clear"]!({ sessionKey: CLI_A, projectId: "beta" }, {} as never);
    expect(calls.map((call) => call[1])).toEqual(["alpha", "alpha"]);
  });

  it.each([
    ["params 없음", undefined],
    ["sessionKey 없음", { url: "https://a.com" }],
    ["sessionKey 빈 문자열", { sessionKey: "", url: "https://a.com" }],
    ["url 없음", { sessionKey: CLI_A }],
    ["url 빈 문자열", { sessionKey: CLI_A, url: "" }],
    ["url 공백뿐", { sessionKey: CLI_A, url: "   " }],
    ["url 이 문자열 아님", { sessionKey: CLI_A, url: 5 }],
  ])("browser.login · %s → INVALID_REQUEST, 포트 0건", async (_name, params) => {
    const { handlers, calls } = build();
    await expect(handlers["browser.login"]!(params, {} as never)).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    expect(calls).toEqual([]);
  });

  it.each([
    ["params 없음", undefined],
    ["sessionKey 없음", {}],
    ["sessionKey 공백", { sessionKey: "  " }],
  ])("browser.clear · %s → INVALID_REQUEST, 포트 0건", async (_name, params) => {
    const { handlers, calls } = build();
    await expect(handlers["browser.clear"]!(params, {} as never)).rejects.toMatchObject({ gatewayError: { code: "INVALID_REQUEST" } });
    expect(calls).toEqual([]);
  });

  it("R-12 telegram 이 기록된 세션·cron·subagent 세션 키는 FORBIDDEN, 포트 0건", async () => {
    const { handlers, calls } = build();
    for (const sessionKey of ["project:alpha:telegram:dm:1", "project:alpha:cron:job-1", "project:alpha:subagent:child"]) {
      await expect(handlers["browser.login"]!({ sessionKey, url: "https://a.com" }, {} as never)).rejects.toMatchObject({
        gatewayError: { code: "FORBIDDEN" },
      });
      await expect(handlers["browser.clear"]!({ sessionKey }, {} as never)).rejects.toMatchObject({ gatewayError: { code: "FORBIDDEN" } });
    }
    expect(calls).toEqual([]);
  });

  it.each([["file:///etc/passwd"], ["http://127.0.0.1:1"], ["http://192.168.0.1/"], ["javascript:alert(1)"]])(
    "R-13 포트가 주소를 거부하면(%s) INVALID_REQUEST 에 주소 거부 문구",
    async (url) => {
      const { handlers } = build(makePort({ ok: false, reason: "address" }));
      await expect(handlers["browser.login"]!({ sessionKey: CLI_A, url }, {} as never)).rejects.toMatchObject({
        gatewayError: { code: "INVALID_REQUEST", message: T.browser.refusedAddress(url) },
      });
    },
  );

  it("unavailable·지우기 실패는 INVALID_REQUEST 에 각자의 문구", async () => {
    const unavailable = build(makePort({ ok: false, reason: "unavailable", detail: "no screen" }));
    await expect(unavailable.handlers["browser.login"]!({ sessionKey: CLI_A, url: "https://a.com" }, {} as never)).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST", message: T.browser.unavailableHere("no screen") },
    });
    const failed = build(makePort(undefined, { ok: false, detail: "EBUSY" }));
    await expect(failed.handlers["browser.clear"]!({ sessionKey: CLI_A }, {} as never)).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST", message: T.browser.clearFailed("EBUSY") },
    });
  });

  describe("등록은 available.browser 일 때만", () => {
    const methodsOf = (ownerCommands: OwnerCommandService) =>
      buildGatewayMethodHandlers({
        locale: "ko",
        logger: new InMemoryStructuredLogger(),
        agentService: {} as never,
        ownerCommands,
      });

    it("포트가 있으면 browser.login·browser.clear 가 등록된다", () => {
      const handlers = methodsOf(makeService(makePort().port));
      expect(handlers["browser.login"]).toBeTypeOf("function");
      expect(handlers["browser.clear"]).toBeTypeOf("function");
    });

    it("포트가 없으면 등록되지 않는다", () => {
      const handlers = methodsOf(makeService(undefined));
      expect(handlers["browser.login"]).toBeUndefined();
      expect(handlers["browser.clear"]).toBeUndefined();
    });
  });
});
