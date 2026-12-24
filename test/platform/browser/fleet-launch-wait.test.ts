/**
 * T-2189 — 막 띄운 Chrome 은 살아 있는 동안 조종 포트를 다시 묻고(모두 4번), 먼저 죽으면 바로 실패한다.
 * macOS 가 Chrome 의 서명을 처음부터 다시 확인하면 첫 코드가 돌기까지 15초쯤 걸려, 한 번만 묻던 fleet 이 막 뜨던 Chrome 을 껐다.
 */
import { describe, expect, it } from "vitest";
import { BrowserFleet, ChromeNotListeningError, type BrowserFleetDeps } from "../../../src/platform/browser/fleet.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { fakeFleetDeps, flush } from "../../helpers/fake-browser.js";

type Question = { readonly port: number; readonly open: () => void; readonly fail: (error: Error) => void };

/** `discover` 를 부를 때마다 하나씩 쌓이고, 테스트가 풀거나 거절한다. */
function setup(over: Partial<BrowserFleetDeps> = {}) {
  const logger = new InMemoryStructuredLogger();
  const questions: Question[] = [];
  const discover = (port: number): Promise<string> =>
    new Promise((resolve, reject) => {
      questions.push({ port, open: () => resolve(`ws://127.0.0.1:${String(port)}/devtools/browser/x`), fail: reject });
    });
  const fake = fakeFleetDeps({ logger, discover, ...over });
  return { ...fake, logger, questions, fleet: new BrowserFleet(fake.deps) };
}

const events = (logger: InMemoryStructuredLogger, event: string) =>
  (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === event);

const notListening = (): Error => new ChromeNotListeningError(9301);

describe("T-2189 막 띄운 Chrome 기다리기", () => {
  it("T-2189 C1 세 번 안 열려도 살아 있으면 다시 묻고, 네 번째에 열리면 성공한다 — Chrome 을 끄지 않는다", async () => {
    const { fleet, questions, launched } = setup();
    const running = fleet.run("daily", "s1", async () => "done");
    for (let i = 0; i < 3; i += 1) {
      await flush();
      questions[i]!.fail(notListening());
    }
    await flush();
    questions[3]!.open();
    expect(await running).toEqual({ ok: true, value: "done" });
    expect(questions.map((q) => q.port)).toEqual([9301, 9301, 9301, 9301]);
    expect({ launched: launched.length, killed: launched[0]!.chrome.killed }).toEqual({ launched: 1, killed: 0 });
  });

  it("T-2189 C2 끝내 안 열리면 네 번 묻고 실패하며, 그 Chrome 을 끄고 칸을 돌려준다", async () => {
    let asked = 0;
    const { fleet, launched, pidFiles, deps } = setup({
      discover: async () => {
        asked += 1;
        throw notListening();
      },
    });
    expect(await fleet.run("daily", "s1", async () => 1)).toEqual({
      ok: false,
      reason: "launch-failed",
      detail: "Chrome did not open its control port 9301",
    });
    expect({ asked, launched: launched.length, killed: launched[0]!.chrome.killed, pidFiles: pidFiles.size }).toEqual({
      asked: 4,
      launched: 1,
      killed: 1,
      pidFiles: 0,
    });
    expect(deps.pool.take("other")).toBe(9301);
  });

  it("T-2189 C3 기다리는 중에 Chrome 이 죽으면 시계가 가지 않아도 바로 실패하고, 진 물음의 늦은 거절은 조용하다", async () => {
    const { fleet, questions, launched, pidFiles, logger, deps } = setup();
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    launched[0]!.chrome.exit();
    const detail = "Chrome exited before opening its control port 9301";
    expect(await running).toEqual({ ok: false, reason: "launch-failed", detail });
    expect(events(logger, "browser.launch_failed")).toEqual([expect.objectContaining({ projectId: "daily", port: 9301, detail })]);
    expect({ asked: questions.length, pidFiles: pidFiles.size }).toEqual({ asked: 1, pidFiles: 0 });
    expect(deps.pool.take("other")).toBe(9301);
    questions[0]!.fail(notListening());
    await flush();
    expect(questions).toHaveLength(1);
  });

  it("T-2189 C4 묻기 전에 이미 죽은 Chrome 도 바로 실패한다", async () => {
    const base = fakeFleetDeps();
    const { fleet, pidFiles } = setup({
      launch: (chromePath, args) => {
        const chrome = base.deps.launch(chromePath, args);
        base.launched[0]!.chrome.exit();
        return chrome;
      },
    });
    expect(await fleet.run("daily", "s1", async () => 1)).toEqual({
      ok: false,
      reason: "launch-failed",
      detail: "Chrome exited before opening its control port 9301",
    });
    expect(pidFiles.size).toBe(0);
  });

  it("T-2189 C5 다른 오류는 다시 묻지 않는다", async () => {
    const { fleet, questions, launched } = setup();
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    questions[0]!.fail(new Error("control endpoint points elsewhere"));
    expect(await running).toMatchObject({ ok: false, reason: "launch-failed", detail: "control endpoint points elsewhere" });
    expect({ asked: questions.length, killed: launched[0]!.chrome.killed }).toEqual({ asked: 1, killed: 1 });
  });

  it("T-2189 C6 포트가 열린 뒤의 연결 실패는 다시 묻지 않는다", async () => {
    const { fleet, questions } = setup({ connect: async () => Promise.reject(new Error("socket refused")) });
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    questions[0]!.fail(notListening());
    await flush();
    questions[1]!.open();
    expect(await running).toMatchObject({ ok: false, reason: "launch-failed", detail: "socket refused" });
    expect(questions).toHaveLength(2);
  });

  it("T-2189 C7 종료가 시작되면 새로 묻지 않는다", async () => {
    const { fleet, questions, launched, pidFiles } = setup();
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    const disposing = fleet.dispose();
    await flush();
    questions[0]!.fail(notListening());
    await disposing;
    expect(await running).toMatchObject({ ok: false, reason: "launch-failed" });
    expect({ asked: questions.length, killed: launched[0]!.chrome.killed, pidFiles: pidFiles.size }).toEqual({ asked: 1, killed: 1, pidFiles: 0 });
  });

  it("T-2189 C8 다시 묻는 중에 종료 상한이 지나 꺼지면 결과는 disposed 이고 더 묻지 않는다", async () => {
    const { fleet, questions, launched, pidFiles, logger } = setup();
    const running = fleet.run("daily", "s1", async () => 1);
    await flush();
    questions[0]!.fail(notListening());
    await flush();
    const disposing = fleet.dispose();
    await flush();
    fleet.killRemaining();
    await disposing;
    questions[1]!.fail(notListening());
    expect(await running).toEqual({ ok: false, reason: "disposed" });
    await flush();
    expect({ asked: questions.length, pidFiles: pidFiles.size }).toEqual({ asked: 2, pidFiles: 0 });
    expect(launched[0]!.chrome.killed).toBeGreaterThanOrEqual(1);
    expect(events(logger, "browser.launch_failed")).toEqual([]);
  });

  it("T-2189 C9 두 로그에 띄운 때부터 걸린 시간이 남는다", async () => {
    const started = setup();
    const running = started.fleet.run("daily", "s1", async () => 1);
    await started.clock.advance(12_000);
    started.questions[0]!.open();
    await running;
    expect(events(started.logger, "browser.started")).toEqual([
      expect.objectContaining({ projectId: "daily", port: 9301, pid: started.launched[0]!.chrome.pid, startMs: 12_000 }),
    ]);

    const failed = setup();
    const failing = failed.fleet.run("daily", "s1", async () => 1);
    await failed.clock.advance(12_000);
    failed.questions[0]!.fail(new Error("nope"));
    await failing;
    expect(events(failed.logger, "browser.launch_failed")).toEqual([
      expect.objectContaining({ projectId: "daily", port: 9301, detail: "nope", startMs: 12_000 }),
    ]);
  });

  it("T-2189 C10 걸린 시간은 마지막 물음이 아니라 띄운 때부터다", async () => {
    const { fleet, questions, clock, logger } = setup();
    const running = fleet.run("daily", "s1", async () => 1);
    for (let i = 0; i < 3; i += 1) {
      await clock.advance(15_000);
      questions[i]!.fail(notListening());
    }
    await clock.advance(15_000);
    questions[3]!.open();
    await running;
    expect(events(logger, "browser.started")).toEqual([expect.objectContaining({ startMs: 60_000 })]);
  });
});
