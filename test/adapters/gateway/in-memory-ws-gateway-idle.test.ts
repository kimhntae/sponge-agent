import { describe, expect, it } from "vitest";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import type { IdleTrigger } from "../../../src/adapters/gateway/in-memory-ws-gateway.js";

/** idle 판정이 불린 계기를 모으는 Gateway. */
function assemble() {
  const idle: IdleTrigger[] = [];
  const { gateway } = createAgentGateway({ gatewayOptions: { onIdle: (trigger: IdleTrigger) => void idle.push(trigger) } });
  (gateway as unknown as { connections: Set<unknown> }).connections.clear();
  let seq = 0;
  const connect = (mode: "cli" | "probe") => {
    const conn = gateway.openConnection();
    conn.receive({
      type: "req",
      id: `connect-${String((seq += 1))}`,
      method: "connect",
      params: { minProtocol: DEFAULT_PROTOCOL_VERSION, maxProtocol: DEFAULT_PROTOCOL_VERSION, client: { id: "t", version: "1", platform: "test", mode } },
    });
    return conn;
  };
  return { gateway, connect, idle };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("단발(probe) 연결과 idle 판정 (4단계 D7 · F6)", () => {
  it("T-136 CLI가 한 번도 붙지 않은 Gateway에 단발 연결이 요청을 보내고 끊겨도 idle 판정이 없다", async () => {
    const app = assemble();
    const conn = app.connect("probe");
    conn.receive({ type: "req", id: "r1", method: "status", params: {} });
    await flush();
    conn.close(1000, "done");
    await flush();
    expect(app.idle).toEqual([]);
    // 이후의 재판정 지점에서도 "한 번도 붙은 적 없는" Gateway로 남는다.
    for (const trigger of ["run-ended", "job-removed", "maintenance-ended"] as IdleTrigger[]) app.gateway.checkIdle(trigger);
    expect(app.idle).toEqual([]);
  });

  it("T-137 대조군 — cli 연결이 끊기면 지금처럼 idle 판정이 일어난다", () => {
    const app = assemble();
    app.connect("cli").close(1000, "bye");
    expect(app.idle).toEqual(["disconnect"]);
  });

  it("T-138 CLI가 붙어 있는 동안의 단발 연결은 CLI 종료로 읽히지 않고, CLI가 나갈 때만 판정한다", () => {
    const app = assemble();
    const cli = app.connect("cli");
    app.connect("probe").close(1000, "done");
    expect(app.idle).toEqual([]);
    cli.close(1000, "bye");
    expect(app.idle).toEqual(["disconnect"]);
  });

  it("핸드셰이크 전에 끊긴 연결은 클라이언트가 아니다 — Gateway가 느릴 때 시간 초과로 끊긴 조회가 Gateway를 꺼뜨리지 않는다", () => {
    const app = assemble();
    // 응답을 못 받아 핸드셰이크 없이 끊긴 연결 여럿(멈췄다 돌아온 Gateway가 한꺼번에 처리한다).
    for (let i = 0; i < 5; i += 1) app.gateway.openConnection().close(1006, "timeout");
    expect(app.idle).toEqual([]);
    for (const trigger of ["run-ended", "job-removed", "maintenance-ended"] as IdleTrigger[]) app.gateway.checkIdle(trigger);
    expect(app.idle).toEqual([]);
  });

  it("핸드셰이크 전인 연결은 붙어 있는 클라이언트로 세지 않는다 — CLI가 나가면 그대로 판정한다", () => {
    const app = assemble();
    const cli = app.connect("cli");
    const pending = app.gateway.openConnection();
    cli.close(1000, "bye");
    expect(app.idle).toEqual(["disconnect"]);
    pending.close(1006, "timeout");
    expect(app.idle).toEqual(["disconnect"]);
  });

  it("T-139 단발 연결로도 status와 project.new를 부를 수 있다 — 연결 방식이 메서드의 결과를 바꾸지 않는다", async () => {
    /** 같은 요청 둘을 주어진 방식의 연결로 보내고 성패·오류 코드를 모은다. */
    const outcomes = async (mode: "cli" | "probe") => {
      const app = assemble();
      const conn = app.connect(mode);
      const sent: Array<Record<string, unknown>> = [];
      const original = conn.push.bind(conn);
      conn.push = ((frame: Record<string, unknown>) => {
        sent.push(frame);
        return original(frame as never);
      }) as typeof conn.push;
      conn.receive({ type: "req", id: "s1", method: "status", params: {} });
      conn.receive({ type: "req", id: "p1", method: "project.new", params: { name: "probe-made" } });
      await flush();
      await flush();
      return ["s1", "p1"].map((id) => {
        const frame = sent.find((f) => f["id"] === id) as { ok?: boolean; error?: { code?: string } } | undefined;
        return { id, answered: frame !== undefined, ok: frame?.ok, code: frame?.error?.code };
      });
    };
    const viaProbe = await outcomes("probe");
    expect(viaProbe.every((o) => o.answered)).toBe(true);
    expect(viaProbe).toEqual(await outcomes("cli"));
  });
});

/** 첫 접속 한도의 판정 입구 — 한도 타이머가 부르는 `checkFirstClient` (T-1314). */
describe("checkFirstClient — 한 번도 클라이언트가 붙지 않은 Gateway 의 첫 접속 한도 (T-1314)", () => {
  function assembleWithLog() {
    const idle: IdleTrigger[] = [];
    const { gateway, logger } = createAgentGateway({ gatewayOptions: { onIdle: (trigger: IdleTrigger) => void idle.push(trigger) } });
    (gateway as unknown as { connections: Set<unknown> }).connections.clear();
    const connect = (mode: "cli" | "probe") => {
      const conn = gateway.openConnection();
      conn.receive({
        type: "req",
        id: `connect-${mode}`,
        method: "connect",
        params: { minProtocol: DEFAULT_PROTOCOL_VERSION, maxProtocol: DEFAULT_PROTOCOL_VERSION, client: { id: "t", version: "1", platform: "test", mode } },
      });
      return conn;
    };
    const idleLogs = () =>
      (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "gateway.idle" && e["reason"] === "no-client-yet");
    return { gateway, connect, idle, idleLogs };
  }

  it("T-1314 아무 연결도 없으면 no-client-yet 를 남기고 first-client-timeout 으로 판정을 한 번 부른다", () => {
    const app = assembleWithLog();
    app.gateway.checkFirstClient();
    expect(app.idle).toEqual(["first-client-timeout"]);
    expect(app.idleLogs()).toHaveLength(1);
  });

  it("T-1314 클라이언트가 붙어 있으면 판정하지 않는다", () => {
    const app = assembleWithLog();
    app.connect("cli");
    app.gateway.checkFirstClient();
    expect(app.idle).toEqual([]);
    expect(app.idleLogs()).toHaveLength(0);
  });

  it("T-1314 한 번 붙었다 떠난 Gateway 는 끊김 판정만 있고 이 입구로 다시 판정하지 않는다", () => {
    const app = assembleWithLog();
    app.connect("cli").close(1000, "bye");
    app.gateway.checkFirstClient();
    expect(app.idle).toEqual(["disconnect"]);
  });

  it("T-1314 probe 연결만 붙어 있거나 다녀갔으면 붙지 않은 것이다 — 판정한다", () => {
    const app = assembleWithLog();
    app.connect("probe").close(1000, "done");
    app.connect("probe");
    app.gateway.checkFirstClient();
    expect(app.idle).toEqual(["first-client-timeout"]);
  });

  it("T-1314 한도가 지난 뒤에는 끊긴 Gateway 처럼 재판정 지점에서 다시 판정한다 — 한도 전에는 하지 않는다", () => {
    const app = assembleWithLog();
    app.gateway.checkIdle("maintenance-ended");
    expect(app.idle).toEqual([]);
    app.gateway.checkFirstClient();
    app.gateway.checkIdle("maintenance-ended");
    expect(app.idle).toEqual(["first-client-timeout", "maintenance-ended"]);
  });

  it("T-1314 한도가 지난 뒤 클라이언트가 붙어 있으면 재판정하지 않는다", () => {
    const app = assembleWithLog();
    app.gateway.checkFirstClient();
    app.connect("cli");
    app.gateway.checkIdle("run-ended");
    expect(app.idle).toEqual(["first-client-timeout"]);
  });

  it("T-1314 핸드셰이크 전인 연결만 있으면 붙지 않은 것이다 — 판정한다", () => {
    const app = assembleWithLog();
    app.gateway.openConnection();
    app.gateway.checkFirstClient();
    expect(app.idle).toEqual(["first-client-timeout"]);
  });
});
