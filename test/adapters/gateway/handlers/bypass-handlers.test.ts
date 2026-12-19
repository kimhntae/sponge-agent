import { describe, expect, it } from "vitest";
import { buildBypassHandlers } from "../../../../src/adapters/gateway/handlers/bypass-handlers.js";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import type { SessionBypassAdmin } from "../../../../src/contracts/security/session-bypass.js";
import { noopRemoval } from "../../../helpers/project-removal.js";

function makeStore() {
  const calls: Array<[string, boolean]> = [];
  const store: SessionBypassAdmin = {
    isOn: () => false,
    set: (sessionKey, on) => void calls.push([sessionKey, on]),
    clearSession: () => undefined,
  };
  return { store, calls };
}

function build(store: SessionBypassAdmin) {
  return buildBypassHandlers({
    ownerCommands: new OwnerCommandService({
      locale: "ko",
      removeProject: noopRemoval,
      bypass: store,
      getSessionTrust: () => undefined,
      getSessionChannelType: () => "cli",
    }),
  });
}

describe("bypass-handlers — 파라미터 해석이 저장소에 닿기 전에 걸러낸다", () => {
  it("PM-14 sessionKey 없이 bypass.set을 부르면 INVALID_REQUEST로 거부하고 저장소를 건드리지 않는다", async () => {
    const { store, calls } = makeStore();
    await expect(build(store)["bypass.set"]!({ on: false }, {} as never)).rejects.toMatchObject({
      gatewayError: { code: "INVALID_REQUEST", message: "sessionKey is required" },
    });
    expect(calls).toEqual([]);
  });

  it("PM-14 끄기는 공백을 걷어낸 sessionKey로 저장소에 전달된다", async () => {
    const { store, calls } = makeStore();
    await expect(build(store)["bypass.set"]!({ sessionKey: "  project:alpha:cli:main  ", on: false }, {} as never)).resolves.toEqual({
      on: false,
      text: expect.any(String),
    });
    expect(calls).toEqual([["project:alpha:cli:main", false]]);
  });
});

describe("bypass-handlers — 응답 text 는 서비스 문구 (명령 통합 D5)", () => {
  it("켜기·끄기·조회의 text 가 서비스 문장과 같다", async () => {
    const { store } = makeStore();
    const owner = { reach: "owner-only", trust: "live-owner" } as const;
    const handlers = buildBypassHandlers({
      ownerCommands: new OwnerCommandService({ locale: "ko", bypass: store, getSessionTrust: () => owner, getSessionChannelType: () => "cli", removeProject: noopRemoval }),
    });
    const T = ownerCommandText("ko").bypass;
    const key = "project:alpha:cli:main";
    expect(await handlers["bypass.set"]!({ sessionKey: key, on: true }, {} as never)).toEqual({ on: true, text: T.turnedOn });
    expect(await handlers["bypass.set"]!({ sessionKey: key, on: false }, {} as never)).toEqual({ on: false, text: T.turnedOff });
    expect(await handlers["bypass.get"]!({ sessionKey: key }, {} as never)).toEqual({ on: false, text: T.state(false) });
  });

  it("PM-14 cron 세션 키로는 bypass.set on 이 거부된다", async () => {
    const { store, calls } = makeStore();
    const handlers = buildBypassHandlers({
      ownerCommands: new OwnerCommandService({
        locale: "ko",
        removeProject: noopRemoval,
        bypass: store,
        getSessionTrust: () => ({ reach: "owner-only", trust: "deferred-owner" }),
        getSessionChannelType: () => "cli",
      }),
    });
    await expect(handlers["bypass.set"]!({ sessionKey: "project:alpha:cron:job-1", on: true }, {} as never)).rejects.toMatchObject({
      gatewayError: { code: "FORBIDDEN" },
    });
    expect(calls).toEqual([]);
  });

  it("PM-14 CLI 가 telegram 세션 키로 bypass 를 켜지 못한다 (결정 B)", async () => {
    const { store, calls } = makeStore();
    const handlers = buildBypassHandlers({
      ownerCommands: new OwnerCommandService({
        locale: "ko",
        removeProject: noopRemoval,
        bypass: store,
        getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
        getSessionChannelType: () => "telegram",
      }),
    });
    await expect(handlers["bypass.set"]!({ sessionKey: "project:alpha:tg:42", on: true }, {} as never)).rejects.toMatchObject({
      gatewayError: { code: "FORBIDDEN", message: ownerCommandText("ko").bypass.cliOnly },
    });
    expect(calls).toEqual([]);
  });

  it("PM-14 소유자 DM·CLI 세션에서는 켜진다", async () => {
    const { store, calls } = makeStore();
    const handlers = buildBypassHandlers({
      ownerCommands: new OwnerCommandService({
        locale: "ko",
        removeProject: noopRemoval,
        bypass: store,
        getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }),
        getSessionChannelType: () => "cli",
      }),
    });
    await handlers["bypass.set"]!({ sessionKey: "project:alpha:cli:main", on: true }, {} as never);
    expect(calls).toEqual([["project:alpha:cli:main", true]]);
  });
});
