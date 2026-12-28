/**
 * 프로젝트 브라우저 fleet — 수명·줄·간격·남은 Chrome 정리 (T-046 design §5 R-9·R-10·E1~E3·E6·E7).
 */
import { describe, expect, it } from "vitest";
import { BrowserFleet } from "../../../src/platform/browser/fleet.js";
import { BrowserPortPool } from "../../../src/platform/browser/port-pool.js";
import { CdpError } from "../../../src/platform/browser/cdp.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { fakeFleetDeps, flush } from "../../helpers/fake-browser.js";

const MIN = 60_000;

describe("BrowserFleet — 수명 (R-9)", () => {
  it("R-9 ① 마지막 동작 10분 뒤 한 번 닫는다 — 9분 59초엔 아직, 중간 동작은 타이머를 다시 잰다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => "ok");
    await clock.advance(9 * MIN);
    await fleet.run("daily", "s1", async () => "again");
    await clock.advance(9 * MIN + 59_000);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Browser.close")).toHaveLength(0);
    expect(fleet.isRunning("daily")).toBe(true);
    await clock.advance(1_000);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Browser.close")).toHaveLength(1);
    expect(fleet.isRunning("daily")).toBe(false);
    expect(launched).toHaveLength(1);
  });

  it("R-9 ② dispose 는 떠 있는 Chrome 을 전부 닫고 pid 파일을 지운다, 이후 동작은 disposed", async () => {
    const { deps, launched, pidFiles } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    await fleet.run("news", "s1", async () => 1);
    expect(pidFiles.size).toBe(2);
    await fleet.dispose();
    expect(launched.map((l) => l.cdp.methods().includes("Browser.close"))).toEqual([true, true]);
    expect(pidFiles.size).toBe(0);
    expect(await fleet.run("daily", "s1", async () => 1)).toEqual({ ok: false, reason: "disposed" });
  });

  it("R-9 닫힐 때 Chrome 이 나가지 않으면 그 pid 만 끈다", async () => {
    const { deps, clock, launched } = fakeFleetDeps({ closeWaitMs: 100 });
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    launched[0]!.cdp.handlers.set("Browser.close", async () => ({}));
    const disposing = fleet.dispose();
    await clock.advance(200);
    await disposing;
    expect(launched[0]!.chrome.killed).toBe(1);
  });

  describe("R-9 ③ 기동 정리", () => {
    const profile = "/state/daily/browser/profile";
    const pidFile = "/state/daily/browser/chrome.pid";

    it("pid 가 살아 있고 명령줄에 그 프로필 경로가 있을 때만 끈다", () => {
      const { deps, pidFiles, killedPids } = fakeFleetDeps({
        processes: { alive: () => true, command: () => `/chrome --user-data-dir=${profile} --remote-debugging-port=9301`, kill: (pid) => killedPids.push(pid) },
      });
      pidFiles.set(pidFile, { pid: 4242, profileDir: profile });
      new BrowserFleet(deps).reapLeftovers(["daily"]);
      expect(killedPids).toEqual([4242]);
      expect(pidFiles.has(pidFile)).toBe(false);
    });

    it.each([
      ["다른 프로필(사용자의 평소 Chrome)", { alive: true, command: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }],
      ["죽은 pid", { alive: false, command: `/chrome --user-data-dir=${profile}` }],
      ["명령줄을 못 읽음", { alive: true, command: undefined }],
    ])("%s → 끄지 않는다", (_label, p) => {
      const killed: number[] = [];
      const { deps, pidFiles } = fakeFleetDeps({
        processes: { alive: () => p.alive, command: () => p.command, kill: (pid) => killed.push(pid) },
      });
      pidFiles.set(pidFile, { pid: 4242, profileDir: profile });
      new BrowserFleet(deps).reapLeftovers(["daily"]);
      expect(killed).toEqual([]);
      expect(pidFiles.has(pidFile)).toBe(false);
    });

    it("T-2335 명령줄을 못 읽은 이유를 로그에 싣는다", () => {
      const logger = new InMemoryStructuredLogger();
      const killed: number[] = [];
      const { deps, pidFiles } = fakeFleetDeps({
        logger,
        processes: {
          alive: () => true,
          command: (_pid, onUnreadable) => {
            onUnreadable?.("가짜 이유");
            return undefined;
          },
          kill: (pid) => killed.push(pid),
        },
      });
      pidFiles.set(pidFile, { pid: 4242, profileDir: profile });
      new BrowserFleet(deps).reapLeftovers(["daily"]);
      expect(killed).toEqual([]);
      expect(pidFiles.has(pidFile)).toBe(false);
      expect(logger.snapshot().filter((entry) => entry.event === "browser.leftover_skipped")).toEqual([
        expect.objectContaining({ level: "warn", reason: "command-unreadable", detail: "가짜 이유" }),
      ]);
    });

    it("T-2335 한글이 든 프로필 경로도 맞으면 그 pid 를 끈다", () => {
      const korean = "/state/한글 폴더/daily/browser/profile";
      const killed: number[] = [];
      const { deps, pidFiles } = fakeFleetDeps({
        paths: () => ({ pidFile, profileDir: korean }),
        processes: { alive: () => true, command: () => `/chrome --user-data-dir=${korean}`, kill: (pid) => killed.push(pid) },
      });
      pidFiles.set(pidFile, { pid: 4242, profileDir: korean });
      new BrowserFleet(deps).reapLeftovers(["daily"]);
      expect(killed).toEqual([4242]);
    });

    it("깨진 pid 파일 → 끄지 않고 지운다", () => {
      const killed: number[] = [];
      const { deps, pidFiles } = fakeFleetDeps({ processes: { alive: () => true, command: () => profile, kill: (pid) => killed.push(pid) } });
      pidFiles.set(pidFile, "corrupt");
      new BrowserFleet(deps).reapLeftovers(["daily"]);
      expect(killed).toEqual([]);
      expect(pidFiles.has(pidFile)).toBe(false);
    });
  });
});

describe("BrowserFleet — 줄과 간격 (R-10)", () => {
  it("R-10 같은 프로젝트 동작 둘을 동시에 넣으면 두 번째는 첫째가 끝나고 2초 뒤에 시작한다", async () => {
    const { deps, clock } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const log: Array<[string, number]> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = fleet.run("daily", "s1", async () => {
      log.push(["first-start", clock.now()]);
      await gate;
      log.push(["first-end", clock.now()]);
    });
    const second = fleet.run("daily", "s2", async () => {
      log.push(["second-start", clock.now()]);
    });
    await flush();
    await clock.advance(5_000);
    expect(log.map(([k]) => k)).toEqual(["first-start"]);
    release();
    await first;
    await clock.advance(1_999);
    expect(log.map(([k]) => k)).toEqual(["first-start", "first-end"]);
    await clock.advance(1);
    await second;
    const end = log.find(([k]) => k === "first-end")![1];
    const start = log.find(([k]) => k === "second-start")![1];
    expect(start - end).toBeGreaterThanOrEqual(2_000);
  });

  it("R-10 다른 프로젝트는 서로 기다리지 않는다", async () => {
    const { deps } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const daily = fleet.run("daily", "s1", async () => {
      await gate;
      order.push("daily");
    });
    await fleet.run("news", "s1", async () => {
      order.push("news");
    });
    release();
    await daily;
    expect(order).toEqual(["news", "daily"]);
  });

  it("R-10 같은 프로젝트의 두 대화는 서로 다른 브라우저 컨텍스트, 같은 대화는 같은 컨텍스트", async () => {
    const { deps, clock } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const a = await fleet.run("daily", "s1", async (tab, info) => [tab.contextId, info.fresh] as const);
    await clock.advance(2_000);
    const b = await fleet.run("daily", "s2", async (tab, info) => [tab.contextId, info.fresh] as const);
    await clock.advance(2_000);
    const again = await fleet.run("daily", "s1", async (tab, info) => [tab.contextId, info.fresh] as const);
    expect(a.ok && b.ok && again.ok).toBe(true);
    if (!a.ok || !b.ok || !again.ok) return;
    expect(a.value[0]).not.toBe(b.value[0]);
    expect(again.value).toEqual([a.value[0], false]);
    expect(a.value[1]).toBe(true);
  });

  it("PM-28 R-11 ④ 컨텍스트를 만들 때마다 내려받기 deny 를 한 번 보낸다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    await clock.advance(2_000);
    await fleet.run("daily", "s2", async () => 1);
    const downloads = launched[0]!.cdp.sent.filter((c) => c.method === "Browser.setDownloadBehavior");
    // One per anonymous context, plus one for the profile's default context when Chrome starts (T-1471 — logged-in windows).
    expect(downloads.filter((c) => c.params["browserContextId"] !== undefined)).toHaveLength(2);
    expect(downloads.filter((c) => c.params["browserContextId"] === undefined)).toHaveLength(1);
    expect(downloads.every((c) => c.params["behavior"] === "deny")).toBe(true);
  });
});

describe("BrowserFleet — 환경·칸 (E1~E3·E6·E7)", () => {
  it("E1 Chrome 이 없으면 unavailable, 띄우지 않는다", async () => {
    const { deps, launched } = fakeFleetDeps({ availability: { ok: false, reason: "no-chrome" } });
    expect(await new BrowserFleet(deps).run("daily", "s1", async () => 1)).toEqual({ ok: false, reason: "unavailable", detail: "no-chrome" });
    expect(launched).toHaveLength(0);
  });

  it("E2 칸이 다 차면 no-slot, 다른 프로젝트 Chrome 은 그대로", async () => {
    const { deps, launched } = fakeFleetDeps({ pool: new BrowserPortPool([9301, 9302]) });
    const fleet = new BrowserFleet(deps);
    await fleet.run("a", "s", async () => 1);
    await fleet.run("b", "s", async () => 1);
    expect(await fleet.run("c", "s", async () => 1)).toEqual({ ok: false, reason: "no-slot" });
    expect(launched.flatMap((l) => l.cdp.methods()).filter((m) => m === "Browser.close")).toHaveLength(0);
    expect(fleet.isRunning("a") && fleet.isRunning("b")).toBe(true);
  });

  it("E3 칸의 포트를 남이 잡고 있으면 port-busy, 풀 밖 포트로 띄우지 않는다", async () => {
    const { deps, launched } = fakeFleetDeps({ isPortFree: async () => false });
    const result = await new BrowserFleet(deps).run("daily", "s1", async () => 1);
    expect(result).toMatchObject({ ok: false, reason: "port-busy" });
    expect(launched).toHaveLength(0);
  });

  it("E3 Chrome 이 조종 포트를 못 열면 launch-failed, 그 pid 를 끄고 칸을 돌려준다", async () => {
    const { deps, launched, pidFiles } = fakeFleetDeps({ discover: async () => Promise.reject(new Error("no port")) });
    const fleet = new BrowserFleet(deps);
    expect(await fleet.run("daily", "s1", async () => 1)).toMatchObject({ ok: false, reason: "launch-failed" });
    expect(launched[0]!.chrome.killed).toBe(1);
    expect(launched[0]!.args).toContain("--remote-debugging-port=9301");
    expect(pidFiles.size).toBe(0);
    expect(deps.pool.take("other")).toBe(9301);
  });

  it("E6 입력 호출 시간 초과는 실패 결과가 되고 줄이 풀려 다음 동작이 돈다", async () => {
    const { deps, clock } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const failed = await fleet.run("daily", "s1", async () => {
      throw new CdpError("timeout", "Input.dispatchMouseEvent", "no answer in 10000ms");
    });
    expect(failed).toMatchObject({ ok: false, reason: "cdp" });
    await clock.advance(2_000);
    expect(await fleet.run("daily", "s1", async () => "next")).toEqual({ ok: true, value: "next" });
  });

  it("E7 closeSession 뒤 같은 대화는 새 컨텍스트, 옛 컨텍스트 폐기 명령 한 번", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const first = await fleet.run("daily", "s1", async (tab) => tab.contextId);
    expect(await fleet.closeSession("daily", "s1")).toBe(true);
    await clock.advance(2_000);
    const second = await fleet.run("daily", "s1", async (tab, info) => [tab.contextId, info.fresh] as const);
    const disposes = launched[0]!.cdp.sent.filter((c) => c.method === "Target.disposeBrowserContext");
    expect(disposes).toEqual([expect.objectContaining({ params: { browserContextId: first.ok && first.value } })]);
    expect(second.ok && second.value[0]).not.toBe(first.ok && first.value);
    expect(second.ok && second.value[1]).toBe(true);
  });

  it("Chrome 이 스스로 나가면 칸·pid 파일을 정리하고 다음 동작이 새로 띄운다", async () => {
    const { deps, clock, launched, pidFiles } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    launched[0]!.cdp.close();
    launched[0]!.chrome.exit();
    await flush();
    expect(fleet.isRunning("daily")).toBe(false);
    expect(pidFiles.size).toBe(0);
    await clock.advance(2_000);
    await fleet.run("daily", "s1", async () => 1);
    expect(launched).toHaveLength(2);
  });

  it("PM-27 프로젝트마다 다른 프로필 폴더로 띄운다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s", async () => 1);
    await fleet.run("news", "s", async () => 1);
    const dirs = launched.map((l) => l.args.find((a) => a.startsWith("--user-data-dir=")));
    expect(dirs).toEqual(["--user-data-dir=/state/daily/browser/profile", "--user-data-dir=/state/news/browser/profile"]);
  });
});

describe("BrowserFleet — 로그인한 창·로그인 창·로그인 상태 지우기 (T-1471 R-5·R-6·R-7)", () => {
  it("PM-27 익명 창은 기본 컨텍스트를 쓰지 않는다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const result = await fleet.run("daily", "s1", async (tab) => tab);
    expect(result.ok && result.value.window).toBe("anonymous");
    const created = launched[0]!.cdp.sent.filter((c) => c.method === "Target.createTarget");
    expect(created).toHaveLength(1);
    expect(created[0]!.params["browserContextId"]).toEqual(expect.any(String));
    expect(await fleet.closeSession("daily", "s1")).toBe(true);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Target.disposeBrowserContext")).toHaveLength(1);
    expect(launched[0]!.cdp.methods()).not.toContain("Target.closeTarget");
  });

  it("R-5 로그인한 창은 browserContextId 없이 열고 Target.closeTarget 으로만 닫는다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const opened = await fleet.run("daily", "s1", async (tab) => tab, { window: "logged-in" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.window).toBe("logged-in");
    expect(opened.value.contextId).toBeUndefined();
    const cdp = launched[0]!.cdp;
    const created = cdp.sent.filter((c) => c.method === "Target.createTarget");
    expect(created).toHaveLength(1);
    expect(created[0]!.params["browserContextId"]).toBeUndefined();
    expect(cdp.methods()).not.toContain("Target.createBrowserContext");
    expect(await fleet.closeSession("daily", "s1")).toBe(true);
    const closes = cdp.sent.filter((c) => c.method === "Target.closeTarget");
    expect(closes).toEqual([expect.objectContaining({ params: { targetId: opened.value.targetId } })]);
    expect(cdp.methods()).not.toContain("Target.disposeBrowserContext");
  });

  it("R-5 대화가 다른 종류의 창을 열면 지금 창을 그 종류에 맞게 닫고 새로 연다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const anon = await fleet.run("daily", "s1", async (tab) => tab);
    await clock.advance(2_000);
    const logged = await fleet.run("daily", "s1", async (tab, info) => [tab, info.fresh] as const, { window: "logged-in" });
    expect(anon.ok && logged.ok).toBe(true);
    if (!anon.ok || !logged.ok) return;
    expect(logged.value[1]).toBe(true);
    expect(logged.value[0].targetId).not.toBe(anon.value.targetId);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Target.disposeBrowserContext")).toHaveLength(1);
    await clock.advance(2_000);
    await fleet.run("daily", "s1", async () => 1, { window: "anonymous" });
    expect(launched[0]!.cdp.methods().filter((m) => m === "Target.closeTarget")).toHaveLength(1);
  });

  it("R-5 openLoginWindow 로 연 창은 어느 대화의 현재 창으로도 돌아오지 않는다", async () => {
    const { deps, clock } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const login = await fleet.openLoginWindow("daily", async (tab) => tab);
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    expect(login.value.contextId).toBeUndefined();
    expect(login.value.sessionKey).toBe("");
    await clock.advance(2_000);
    const loggedIn = await fleet.run("daily", "s1", async (tab) => tab, { window: "logged-in" });
    await clock.advance(2_000);
    const anon = await fleet.run("daily", "s2", async (tab) => tab);
    await clock.advance(2_000);
    const noWindow = await fleet.run("daily", "", async () => 1, { openWindow: false });
    expect(loggedIn.ok && loggedIn.value.targetId).not.toBe(login.value.targetId);
    expect(anon.ok && anon.value.targetId).not.toBe(login.value.targetId);
    expect(noWindow).toEqual({ ok: false, reason: "no-window" });
  });

  it("R-6 로그인 창이 떠 있는 동안은 10분이 지나도 Chrome 을 닫지 않는다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const login = await fleet.openLoginWindow("daily", async (tab) => tab);
    expect(login.ok).toBe(true);
    await clock.advance(30 * MIN);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Browser.close")).toHaveLength(0);
    expect(fleet.isRunning("daily")).toBe(true);
  });

  it("R-6 사용자가 로그인 창을 닫으면(detachedFromTarget) 그때부터 10분 — 9분 59초엔 아직, 10분에 한 번", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const login = await fleet.openLoginWindow("daily", async (tab) => tab);
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    await clock.advance(20 * MIN);
    launched[0]!.cdp.emit({ method: "Target.detachedFromTarget", params: { sessionId: login.value.sessionId } });
    await clock.advance(9 * MIN + 59_000);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Browser.close")).toHaveLength(0);
    await clock.advance(1_000);
    expect(launched[0]!.cdp.methods().filter((m) => m === "Browser.close")).toHaveLength(1);
    expect(fleet.isRunning("daily")).toBe(false);
  });

  it("PM-27 로그인 상태 지우기는 Chrome 을 닫고 프로필 폴더를 지운다", async () => {
    const order: string[] = [];
    const running: boolean[] = [];
    let fleetRef: BrowserFleet | undefined;
    const { deps, clock, launched } = fakeFleetDeps({
      removeProfile: (dir) => {
        order.push(`remove:${dir}`);
        running.push(fleetRef!.isRunning("daily"));
        return { ok: true };
      },
    });
    const fleet = new BrowserFleet(deps);
    fleetRef = fleet;
    await fleet.run("daily", "s1", async () => {
      order.push("run1");
    });
    const clearing = fleet.clearProfile("daily");
    const second = fleet.run("daily", "s1", async () => {
      order.push(`run2:launched=${String(launched.length)}`);
    });
    await clock.advance(2_000);
    expect(await clearing).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true, value: undefined });
    expect(order).toEqual(["run1", "remove:/state/daily/browser/profile", "run2:launched=2"]);
    expect(running).toEqual([false]);
    expect(launched[0]!.cdp.methods()).toContain("Browser.close");
  });

  it("R-7 프로필을 지우지 못하면 clearProfile 이 오류 결과를 돌려준다", async () => {
    const { deps, launched } = fakeFleetDeps({ removeProfile: () => ({ ok: false, detail: "EBUSY" }) });
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    expect(await fleet.clearProfile("daily")).toEqual({ ok: false, detail: "EBUSY" });
    expect(launched[0]!.cdp.methods()).toContain("Browser.close");
    expect(fleet.isRunning("daily")).toBe(false);
  });

  it("closeProject 는 그 프로젝트 Chrome 만 닫고, 없는 프로젝트는 아무 일도 없다", async () => {
    const { deps, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    await fleet.run("news", "s1", async () => 1);
    await fleet.closeProject("daily");
    await fleet.closeProject("nothing");
    expect(fleet.isRunning("daily")).toBe(false);
    expect(fleet.isRunning("news")).toBe(true);
    expect(launched.map((l) => l.cdp.methods().includes("Browser.close"))).toEqual([true, false]);
  });

  it("removeProfileNow 는 Chrome 이 떠 있으면 거부하고 꺼져 있으면 지운다", async () => {
    const { deps, removedProfiles } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    expect(fleet.isRunning("daily")).toBe(false);
    await fleet.run("daily", "s1", async () => 1);
    expect(fleet.isRunning("daily")).toBe(true);
    expect(fleet.removeProfileNow("daily")).toMatchObject({ ok: false });
    expect(removedProfiles).toEqual([]);
    await fleet.closeProject("daily");
    expect(fleet.removeProfileNow("daily")).toEqual({ ok: true });
    expect(removedProfiles).toEqual(["/state/daily/browser/profile"]);
  });
});

describe("BrowserFleet — 실행 인자와 세션 쿠키 로그인 (T-1981)", () => {
  const KEEP = "--restore-last-session";
  const count = (args: readonly string[]) => args.filter((arg) => arg === KEEP).length;

  it("PM-26 실행 인자 전체 — 시작 창을 막고, 열 주소는 하나도 넘기지 않는다", async () => {
    const { deps, launched } = fakeFleetDeps();
    await new BrowserFleet(deps).run("daily", "s1", async () => 1);
    expect(launched[0]!.args).toEqual([
      "--remote-debugging-port=9301",
      "--user-data-dir=/state/daily/browser/profile",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-startup-window",
      KEEP,
    ]);
    expect(launched[0]!.args.filter((arg) => !arg.startsWith("--"))).toEqual([]);
  });

  it("T-1981 첫 실행과 유휴 종료 뒤 다시 켤 때 모두 세션 쿠키를 남기는 옵션으로 띄운다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    expect(count(launched[0]!.args)).toBe(1);
    await clock.advance(10 * MIN);
    expect(fleet.isRunning("daily")).toBe(false);
    await fleet.run("daily", "s1", async () => 1);
    expect(launched).toHaveLength(2);
    expect(launched[1]!.args).toEqual(launched[0]!.args);
    expect(count(launched[1]!.args)).toBe(1);
  });

  it("T-1981 Chrome 이 스스로 나간 뒤 다시 켤 때도 같은 옵션으로 띄운다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    launched[0]!.cdp.close();
    launched[0]!.chrome.exit();
    await clock.advance(2_000);
    await fleet.run("daily", "s1", async () => 1);
    expect(launched).toHaveLength(2);
    expect(launched[1]!.args).toEqual(launched[0]!.args);
    expect(count(launched[1]!.args)).toBe(1);
  });

  it("T-1981 로그인 상태를 지운 뒤의 실행에도 옵션이 있고 프로필 경로는 같다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    await fleet.run("daily", "s1", async () => 1);
    expect(await fleet.clearProfile("daily")).toEqual({ ok: true });
    await clock.advance(2_000);
    await fleet.run("daily", "s1", async () => 1);
    expect(launched).toHaveLength(2);
    expect(count(launched[1]!.args)).toBe(1);
    expect(launched[1]!.args).toContain("--user-data-dir=/state/daily/browser/profile");
  });

  it("PM-26 다시 켜도 요청한 창만 연다 — 지난 실행의 페이지로 이동하지 않는다", async () => {
    const { deps, clock, launched } = fakeFleetDeps();
    const fleet = new BrowserFleet(deps);
    const open = () =>
      fleet.run("daily", "s1", async (tab) => tab.send("Page.navigate", { url: "https://shop.example/orders" }), { window: "logged-in" });
    expect((await open()).ok).toBe(true);
    await clock.advance(10 * MIN);
    expect(fleet.isRunning("daily")).toBe(false);
    expect((await fleet.run("daily", "s1", async () => 1, { window: "logged-in" })).ok).toBe(true);
    const created = launched.map((l) => l.cdp.sent.filter((c) => c.method === "Target.createTarget").map((c) => c.params));
    expect(created).toEqual([[{ url: "about:blank", newWindow: true }], [{ url: "about:blank", newWindow: true }]]);
    expect(launched[0]!.cdp.methods()).toContain("Page.navigate");
    expect(launched[1]!.cdp.methods()).not.toContain("Page.navigate");
  });
});
