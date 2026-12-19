/**
 * T-1759 — 종료 상한을 넘긴 순간 fleet 이 띄운 Chrome 을 남김없이 끝낸다(`killRemaining`).
 * 떠 있는 것·켜지는 중인 것·이미 닫히는 중인 것이 모두 대상이고, 자기가 띄운 자식 핸들로만 끝낸다.
 */
import { describe, expect, it, vi } from "vitest";
import { BrowserFleet, type BrowserFleetDeps } from "../../../src/platform/browser/fleet.js";
import { BrowserPortPool } from "../../../src/platform/browser/port-pool.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { fakeFleetDeps, flush } from "../../helpers/fake-browser.js";

const PID_FILE = "/state/daily/browser/chrome.pid";

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const events = (logger: InMemoryStructuredLogger, event: string) =>
  (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);

function setup(over: Partial<BrowserFleetDeps> = {}) {
  const logger = new InMemoryStructuredLogger();
  const fake = fakeFleetDeps({ logger, ...over });
  return { ...fake, logger, fleet: new BrowserFleet(fake.deps) };
}

describe("BrowserFleet.killRemaining (T-1759)", () => {
  it("W1 기록된 자식 핸들만 kill — chrome.pid 의 pid 는 읽지 않는다", async () => {
    const processKill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { fleet, launched, pidFiles, killedPids, logger } = setup();
      await fleet.run("daily", "s1", async () => 1);
      const { chrome } = launched[0]!;
      pidFiles.set(PID_FILE, { pid: 4242, profileDir: "/state/daily/browser/profile" });
      fleet.killRemaining();
      expect(chrome.killed).toBe(1);
      expect(killedPids).toEqual([]);
      expect(processKill).not.toHaveBeenCalled();
      expect(pidFiles.size).toBe(0);
      expect(events(logger, "browser.killed")).toEqual([
        expect.objectContaining({ level: "warn", projectId: "daily", pid: chrome.pid, reason: "shutdown-timeout" }),
      ]);
    } finally {
      processKill.mockRestore();
    }
  });

  it("W2 켜지는 중(discover 대기)에 killRemaining → 그 자식을 끝내고 pid 파일을 지운다", async () => {
    const g = gate();
    const { fleet, launched, pidFiles, logger } = setup({
      discover: async (port) => {
        await g.wait;
        return `ws://127.0.0.1:${String(port)}/devtools/browser/x`;
      },
    });
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    const disposing = fleet.dispose();
    await flush();
    expect(pidFiles.size).toBe(1);
    fleet.killRemaining();
    expect({ killed: launched[0]!.chrome.killed, pidFiles: pidFiles.size }).toEqual({ killed: 1, pidFiles: 0 });
    expect(events(logger, "browser.killed")).toHaveLength(1);
    g.open();
    await disposing;
    expect(await running).toEqual({ ok: false, reason: "disposed" });
  });

  it("W2 유휴로 닫히는 중에 dispose → 그 닫기를 기다리고, killRemaining 이 끝낸다", async () => {
    const { fleet, launched, pidFiles, clock } = setup({ idleMs: 1_000 });
    await fleet.run("daily", "s1", async () => 1);
    const { chrome, cdp } = launched[0]!;
    cdp.handlers.set("Browser.close", async () => ({}));
    await clock.advance(1_000);
    expect({ running: fleet.isRunning("daily"), pidFiles: pidFiles.size }).toEqual({ running: false, pidFiles: 1 });
    let disposed = false;
    const disposing = fleet.dispose().then(() => void (disposed = true));
    await flush();
    expect(disposed).toBe(false);
    fleet.killRemaining();
    expect({ killed: chrome.killed, pidFiles: pidFiles.size }).toEqual({ killed: 1, pidFiles: 0 });
    await disposing;
  });

  it("D3 닫히는 중이던 Chrome 이 스스로 나가면 dispose 가 풀리고 kill 은 없다", async () => {
    const { fleet, launched, pidFiles, clock } = setup({ idleMs: 1_000 });
    await fleet.run("daily", "s1", async () => 1);
    const { chrome, cdp } = launched[0]!;
    cdp.handlers.set("Browser.close", async () => ({}));
    await clock.advance(1_000);
    const disposing = fleet.dispose();
    chrome.exit();
    await disposing;
    expect({ killed: chrome.killed, pidFiles: pidFiles.size }).toEqual({ killed: 0, pidFiles: 0 });
  });

  it("W3 정상으로 닫힌 프로젝트에는 kill 도 로그도 없다", async () => {
    const { fleet, launched, logger } = setup();
    await fleet.run("daily", "s1", async () => 1);
    await fleet.dispose();
    expect(() => fleet.killRemaining()).not.toThrow();
    expect(launched[0]!.chrome.killed).toBe(0);
    expect(events(logger, "browser.killed")).toHaveLength(0);
  });

  it("W4 첫 프로젝트의 kill 이 던져도 둘째를 끝내고, 첫째의 pid 파일은 남긴다", async () => {
    const { fleet, launched, pidFiles, logger } = setup();
    await fleet.run("daily", "s1", async () => 1);
    await fleet.run("news", "s1", async () => 1);
    const [first, second] = [launched[0]!.chrome, launched[1]!.chrome];
    first.kill = () => {
      throw new Error("no permission");
    };
    expect(() => fleet.killRemaining()).not.toThrow();
    expect(second.killed).toBe(1);
    expect([...pidFiles.keys()]).toEqual([PID_FILE]);
    expect(events(logger, "browser.kill_failed")).toEqual([
      expect.objectContaining({ level: "warn", projectId: "daily", pid: first.pid, detail: "no permission" }),
    ]);
    expect(events(logger, "browser.killed").map((e) => e["projectId"])).toEqual(["news"]);
  });

  it("W5 포트 확인 중에 dispose·killRemaining → 새로 띄우지 않고 disposed 로 답하며 칸을 돌려준다", async () => {
    const g = gate();
    const pool = new BrowserPortPool([9301]);
    const { fleet, launched, pidFiles } = setup({
      pool,
      isPortFree: async () => {
        await g.wait;
        return true;
      },
    });
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    const disposing = fleet.dispose();
    fleet.killRemaining();
    g.open();
    await disposing;
    expect(await running).toEqual({ ok: false, reason: "disposed" });
    expect({ launched: launched.length, pidFiles: pidFiles.size, slot: pool.take("news") }).toEqual({
      launched: 0,
      pidFiles: 0,
      slot: 9301,
    });
    expect(await fleet.run("daily", "s1", async () => 1)).toEqual({ ok: false, reason: "disposed" });
    expect(launched).toHaveLength(0);
  });

  it("두 번 불러도 한 번만 끝내고, 띄운 것이 없으면 아무것도 하지 않는다", async () => {
    const { fleet, launched, logger } = setup();
    fleet.killRemaining();
    expect(logger.snapshot()).toHaveLength(0);
    await fleet.run("daily", "s1", async () => 1);
    fleet.killRemaining();
    fleet.killRemaining();
    expect(launched[0]!.chrome.killed).toBe(1);
    expect(events(logger, "browser.killed")).toHaveLength(1);
  });
});
