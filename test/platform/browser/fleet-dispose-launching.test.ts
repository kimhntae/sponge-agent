/**
 * T-1491 — Gateway 종료(dispose)가 켜지는 중인 프로젝트 Chrome 도 기다려 닫는다.
 * launch 와 project.chrome 설정 사이(discover·connect·설정 대기), 간격 대기 중에 dispose 가 끼는 경우를 문(gate)으로 만든다.
 */
import { describe, expect, it } from "vitest";
import { BrowserFleet, type BrowserFleetDeps } from "../../../src/platform/browser/fleet.js";
import { CdpError } from "../../../src/platform/browser/cdp.js";
import { fakeFleetDeps, flush, type FakeCdp } from "../../helpers/fake-browser.js";

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

type Launched = ReturnType<typeof fakeFleetDeps>["launched"];

function closedAll(launched: Launched): boolean[] {
  return launched.map((l) => l.cdp.methods().includes("Browser.close") || l.chrome.killed > 0);
}

/** 한 단계를 문으로 막은 fleet. `stage` 가 그 단계다. */
function gatedFleet(stage: "discover" | "connect" | "setup", over: Partial<BrowserFleetDeps> = {}) {
  const g = gate();
  const base = fakeFleetDeps(over, (cdp: FakeCdp) => {
    if (stage !== "setup") return;
    cdp.handlers.set("Target.setAutoAttach", async () => {
      await g.wait;
      return {};
    });
  });
  const deps: BrowserFleetDeps = {
    ...base.deps,
    ...(stage === "discover"
      ? {
          discover: async (port: number) => {
            await g.wait;
            return base.deps.discover(port);
          },
        }
      : {}),
    ...(stage === "connect"
      ? {
          connect: async (url: string) => {
            await g.wait;
            return base.deps.connect(url);
          },
        }
      : {}),
  };
  return { ...base, deps, gate: g };
}

describe("BrowserFleet — 켜지는 중 dispose (T-1491)", () => {
  it.each(["discover", "connect", "setup"] as const)(
    "C1·C2·C3·C12 %s 대기 중 dispose → 그 Chrome 을 닫고 동작은 실행하지 않는다, 결과는 disposed",
    async (stage) => {
      const { deps, launched, pidFiles, gate: g } = gatedFleet(stage);
      const fleet = new BrowserFleet(deps);
      let ran = false;
      const running = fleet.run("daily", "s1", async () => {
        ran = true;
        return 1;
      });
      await flush();
      expect(launched).toHaveLength(1);
      const disposing = fleet.dispose();
      g.open();
      await disposing;
      const result = await running;
      expect({ closed: closedAll(launched), ran, running: fleet.isRunning("daily"), pidFiles: pidFiles.size, result }).toEqual({
        closed: [true],
        ran: false,
        running: false,
        pidFiles: 0,
        result: { ok: false, reason: "disposed" },
      });
    },
  );

  it("C4 간격 대기 중 dispose → 대기 뒤 새 Chrome 을 띄우지 않는다", async () => {
    const { deps, clock, launched, pidFiles } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    let ran = false;
    const second = fleet.run("daily", "s1", async () => {
      ran = true;
      return 2;
    });
    await flush();
    await fleet.dispose();
    await clock.advance(5_000);
    expect(await second).toEqual({ ok: false, reason: "disposed" });
    expect({ launched: launched.length, closed: closedAll(launched), ran, pidFiles: pidFiles.size }).toEqual({
      launched: 1,
      closed: [true],
      ran: false,
      pidFiles: 0,
    });
  });

  it.each([
    ["discover", "launch-failed"],
    ["connect", "launch-failed"],
  ] as const)("C5·C6 %s 가 거부되면 기다리던 dispose 도 풀리고 run 은 기존 실패 사유(%s)", async (stage, reason) => {
    const g = gate();
    const base = fakeFleetDeps();
    const fail = async (): Promise<never> => {
      await g.wait;
      throw new Error("never came up");
    };
    const deps: BrowserFleetDeps = { ...base.deps, ...(stage === "discover" ? { discover: fail } : { connect: fail }) };
    const fleet = new BrowserFleet(deps);
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    let disposed = false;
    const disposing = fleet.dispose().then(() => {
      disposed = true;
    });
    await flush();
    expect(disposed).toBe(false);
    g.open();
    await disposing;
    expect(await running).toEqual(expect.objectContaining({ ok: false, reason }));
    expect({ killed: base.launched[0]!.chrome.killed, pidFiles: base.pidFiles.size, running: fleet.isRunning("daily") }).toEqual({
      killed: 1,
      pidFiles: 0,
      running: false,
    });
  });

  it("C7 설정 단계가 거부되면 기다리던 dispose 도 풀리고 run 은 기존 실패 사유(cdp)", async () => {
    const g = gate();
    const { deps, launched, pidFiles } = fakeFleetDeps({}, (cdp) => {
      cdp.handlers.set("Target.setAutoAttach", async () => {
        await g.wait;
        throw new CdpError("protocol", "Target.setAutoAttach", "nope");
      });
    });
    const fleet = new BrowserFleet(deps);
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    const disposing = fleet.dispose();
    g.open();
    await disposing;
    expect(await running).toEqual(expect.objectContaining({ ok: false, reason: "cdp" }));
    expect({ closed: closedAll(launched), pidFiles: pidFiles.size, running: fleet.isRunning("daily") }).toEqual({
      closed: [true],
      pidFiles: 0,
      running: false,
    });
  });

  it("C8 시작이 끝나지 않으면 상한은 호출자가 쥔다 — pid 파일은 남아 다음 기동 정리 대상", async () => {
    const { deps, launched, pidFiles, gate: g } = gatedFleet("discover");
    const fleet = new BrowserFleet(deps);
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    const winner = await Promise.race([
      fleet.dispose().then(() => "dispose"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 20)),
    ]);
    expect({ winner, launched: launched.length, pidFiles: pidFiles.size }).toEqual({ winner: "timeout", launched: 1, pidFiles: 1 });
    g.open();
    await running;
  });

  it("C9 dispose 없는 평상시 run 은 그대로 — 동작 결과를 돌려주고 dispose 에서 닫힌다", async () => {
    const { deps, launched, pidFiles, clock } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    expect(await fleet.run("daily", "s1", async () => "a")).toEqual({ ok: true, value: "a" });
    const second = fleet.run("daily", "s1", async () => "b");
    await clock.advance(2_000);
    expect(await second).toEqual({ ok: true, value: "b" });
    expect(fleet.isRunning("daily")).toBe(true);
    await fleet.dispose();
    expect({ launched: launched.length, closed: closedAll(launched), running: fleet.isRunning("daily"), pidFiles: pidFiles.size }).toEqual({
      launched: 1,
      closed: [true],
      running: false,
      pidFiles: 0,
    });
  });

  it("C10 프로젝트 둘이 동시에 켜지는 중 dispose → 둘 다 닫히고 동작은 둘 다 실행되지 않는다", async () => {
    // Two Chromes come up at once: pair each connection with its own Chrome by port (the shared fake takes the last one).
    const { deps: gated, launched, pidFiles, gate: g } = gatedFleet("discover");
    const deps: BrowserFleetDeps = {
      ...gated,
      connect: async (url) => {
        const port = /:(\d+)\//.exec(url)?.[1];
        const own = launched.find((l) => l.args.includes(`--remote-debugging-port=${String(port)}`));
        if (!own) throw new Error("no chrome on that port");
        return own.cdp;
      },
    };
    const fleet = new BrowserFleet(deps);
    const ran: string[] = [];
    const daily = fleet.run("daily", "s1", async () => ran.push("daily"));
    const news = fleet.run("news", "s1", async () => ran.push("news"));
    await flush();
    expect(launched).toHaveLength(2);
    const disposing = fleet.dispose();
    g.open();
    await disposing;
    await Promise.all([daily, news]);
    expect({ closed: closedAll(launched), ran, pidFiles: pidFiles.size }).toEqual({ closed: [true, true], ran: [], pidFiles: 0 });
  });

  it("C11 dispose 를 두 번 불러도(켜지는 중 하나·그 뒤 하나) 둘 다 끝나고 오류가 없다", async () => {
    const { deps, launched, pidFiles, gate: g } = gatedFleet("discover");
    const fleet = new BrowserFleet(deps);
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    const first = fleet.dispose();
    g.open();
    await first;
    await fleet.dispose();
    await running;
    expect({ closed: closedAll(launched), pidFiles: pidFiles.size }).toEqual({ closed: [true], pidFiles: 0 });
  });
});
