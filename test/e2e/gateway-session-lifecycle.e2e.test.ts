/**
 * 세션 모드 `sponge gateway start·status·restart·stop` — **실제 진입점(`bin/sponge.js`)이 실제 Gateway 프로세스를 띄우고 내린다.**
 *
 * 단위 테스트(`gateway-command.test.ts`·`gateway-process.test.ts`)는 결정을 주입된 IO 로 보고, `command-dispatch.e2e` 는
 * 꺼진 상태만 본다. 여기서는 detached 기동·pid 파일·명령 줄 판정·status RPC 가 실제 프로세스와 포트로 만난다 —
 * status 조회가 Gateway 를 꺼뜨리거나(10-08 에 실제로 있었다) restart 가 이전 프로세스에 막히는 실패는 여기서만 보인다.
 * 사람이 돌리던 통합 TC 의 ①~⑧ 을 같은 기대값으로 옮겼다(T-903 에서 그 TC 를 폐기).
 * 동시 기동 경쟁(TC-DAEMON-45)은 `gateway-concurrent-start.e2e.test.ts` 에 있다 — 한 파일의 테스트는 차례로 돌아서, 같이 두면
 * e2e 전체가 이 파일 하나를 기다렸다(T-1813).
 *
 * 샌드박스·실행·판정 헬퍼와 격리 규칙은 `test/helpers/gateway-lifecycle-sandbox.ts` 머리 주석에 있다.
 */
import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GATEWAY_LAUNCHED_UP_TIMEOUT_MS } from "../../src/core/gateway/ensure-policy.js";
import { GATEWAY_STOP_TIMEOUT_MS } from "../../src/entrypoints/sponge/commands/gateway.js";
import { canConnect } from "../helpers/gateway-boot.js";
import {
  AFTER_EACH_TIMEOUT_MS,
  BODY_CHECK_MARGIN_MS,
  COMMAND_TIMEOUT_MS,
  REAPER_GRACE_MS,
  bootLogTail,
  cleanupSandbox,
  detachedChildOf,
  expectPairGone,
  expectServing,
  gatewayPair,
  groupAlive,
  isAlive,
  readPid,
  sponge,
  spongeWith,
  useLifecycleSandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";

const sandboxes = useLifecycleSandbox();

/**
 * 끊긴 CLI 의 고아 Gateway 가 부팅해 pid 파일에 이름을 적을 때까지 기다리는 상한 — reaper 가 지켜보는 유예와 같다.
 * 그보다 일찍 포기하면 reaper 는 아직 지켜보는데 테스트만 부하 아래에서 먼저 실패한다(T-1369: 60초가 CLI 의 응답 대기와
 * 같은 값이라 부팅이 그만큼 늦은 부하에서 넘겼다). 유예가 지나면 reaper 도 더는 보지 않으므로 더 길게 기다릴 이유가 없다.
 * 조건이 참이 되는 즉시 끝나므로 정상 실행의 시간은 늘지 않는다.
 */
const ORPHAN_GATEWAY_NAMED_TIMEOUT_MS = REAPER_GRACE_MS;
/** reaper 가 이름 적힌 Gateway 를 보고 신호를 보낸 뒤 죽는 것을 기다리는 상한 — 부하 아래 신호 처리 지연을 견딘다. */
const REAPER_KILL_TIMEOUT_MS = 30_000;
/** SL-LEAK-2 의 한도 — 끊기까지(명령 한도) + 이름 적힘 대기 + 거둠 대기 + 본문 여유. e2e 기본 한도(120초)로는 대기 상한을 못 담는다. */
const SL_LEAK_2_TIMEOUT_MS = COMMAND_TIMEOUT_MS + ORPHAN_GATEWAY_NAMED_TIMEOUT_MS + REAPER_KILL_TIMEOUT_MS + 30_000;

/**
 * The commands SL-1 runs, in order. The scenario consumes this list step by step, so the test's own limit is
 * derived from it (commands x per-command limit) instead of a hand-written number that goes stale when a step is added.
 */
const SL1_SEQUENCE = [
  { step: "off", args: ["gateway", "status"] },
  { step: "start", args: ["gateway", "start"] },
  { step: "again", args: ["gateway", "start"] },
  { step: "status-1", args: ["gateway", "status"] },
  { step: "status-2", args: ["gateway", "status"] },
  { step: "restart", args: ["gateway", "restart"] },
  { step: "stop", args: ["gateway", "stop"] },
  { step: "after", args: ["gateway", "status"] },
  { step: "stop-again", args: ["gateway", "stop"] },
] as const;
type Sl1Step = (typeof SL1_SEQUENCE)[number]["step"];
const SL1_TIMEOUT_MS = SL1_SEQUENCE.length * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS;

describe("세션 모드 sponge gateway — 실제 진입점이 실제 Gateway 를 띄우고 내린다", () => {
  it("SL-1 ①~⑦ start · 두 번째 start · status 두 번 · restart · stop · 두 번째 stop 왕복", async () => {
    const box = await sandboxes.make();
    let cursor = 0;
    // Runs the next listed command; a step out of order means the list and the scenario drifted apart.
    const run = (step: Sl1Step): ReturnType<typeof sponge> => {
      const entry = SL1_SEQUENCE[cursor++];
      expect(entry?.step).toBe(step);
      return sponge(box, ...entry!.args);
    };

    // ① Off: session mode, not running.
    const off = await run("off");
    expect(off.status).toBe(0);
    expect(off.stdout).toContain("실행 중 아님");
    expect(off.stdout).toContain("세션 모드");

    // ② start: exit 0 and the pid file's pid is the one answering on the port.
    const start = await run("start");
    expect(start.status, `${start.stderr}\n${bootLogTail(box)}`).toBe(0);
    expect(start.stdout).toContain("Gateway를 시작했습니다");
    const first = await expectServing(box);
    expect(start.stdout).toContain(`pid ${String(first)}`);

    // ③ A second start reports the running pid and starts nothing new.
    const again = await run("again");
    expect(again.status).toBe(0);
    expect(again.stdout).toContain(`이미 실행 중입니다 (pid ${String(first)})`);
    expect(await expectServing(box)).toBe(first);

    // ④ Two status calls: pid, keep-alive reasons and log path — and the Gateway survives being asked.
    for (let i = 0; i < 2; i++) {
      const status = await run(i === 0 ? "status-1" : "status-2");
      expect(status.status).toBe(0);
      expect(status.stdout).toContain(`실행 중 (pid ${String(first)})`);
      expect(status.stdout).toContain("상주 사유: 없음 — 마지막 CLI 연결이 끊기면 종료됩니다");
      expect(status.stdout).toContain(path.join(box.dataDir, "logs", "gateway.log"));
    }
    expect(await expectServing(box)).toBe(first);

    // ⑤ restart waits for the old process to exit, then a new one serves the port.
    const restart = await run("restart");
    expect(restart.status, `${restart.stderr}\n${bootLogTail(box)}`).toBe(0);
    expect(restart.stdout).not.toContain("이미 실행 중");
    const second = await expectServing(box);
    expect(second).not.toBe(first);
    expect(isAlive(first)).toBe(false);

    // ⑥ stop returns after the exit is confirmed: the port is closed and status says not running.
    const stop = await run("stop");
    expect(stop.status).toBe(0);
    expect(stop.stdout).toContain(`Gateway 종료 (pid ${String(second)})`);
    expect(isAlive(second)).toBe(false);
    expect(await canConnect(box.port)).toBe(false);
    const after = await run("after");
    expect(after.stdout).toContain("실행 중 아님");

    // ⑦ A second stop is not an error.
    const stopAgain = await run("stop-again");
    expect(stopAgain.status).toBe(0);
    expect(stopAgain.stdout).toContain("실행 중인 Gateway가 없습니다");
    expect(cursor).toBe(SL1_SEQUENCE.length);
  }, SL1_TIMEOUT_MS);

  it("SL-2 ⑧ 죽은 pid 가 남은 pid 파일은 실행 중 아님으로 읽히고 start 를 막지 않는다", async () => {
    const box = await sandboxes.make();
    fs.mkdirSync(path.dirname(box.pidFile), { recursive: true });
    // Above the macOS pid ceiling, so it never names a live process there; on Linux a live non-Gateway pid reads the same.
    fs.writeFileSync(box.pidFile, "999999");

    const status = await sponge(box, "gateway", "status");
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("실행 중 아님");

    const start = await sponge(box, "gateway", "start");
    expect(start.status, `${start.stderr}\n${bootLogTail(box)}`).toBe(0);
    expect(start.stdout).toContain("Gateway를 시작했습니다");
    const pid = await expectServing(box);
    expect(pid).not.toBe(999999);
  });
});

describe("정리 경로를 끊어도 테스트 Gateway 가 남지 않는다 (T-1312)", () => {
  it("SL-LEAK-4 명령 한도는 CLI 의 가장 긴 대기보다 길고, afterEach 한도는 명령 한도보다 길다", () => {
    expect(COMMAND_TIMEOUT_MS).toBeGreaterThan(GATEWAY_STOP_TIMEOUT_MS + GATEWAY_LAUNCHED_UP_TIMEOUT_MS);
    expect(AFTER_EACH_TIMEOUT_MS).toBeGreaterThan(COMMAND_TIMEOUT_MS);
    // SL-1 chains every listed command in one test, so its limit must cover all of them at their per-command limit.
    expect(SL1_TIMEOUT_MS).toBeGreaterThanOrEqual(SL1_SEQUENCE.length * COMMAND_TIMEOUT_MS);
  });

  it("SL-LEAK-1 정상 경로 — 떠 있는 Gateway 를 정리가 끄고, 끝난 시점에 Gateway·래퍼·reaper·폴더가 없다", async () => {
    const box = await sandboxes.make();
    const start = await sponge(box, "gateway", "start");
    expect(start.status, `${start.stderr}\n${bootLogTail(box)}`).toBe(0);
    await expectServing(box);
    const pair = gatewayPair(box);

    // A test that failed with its Gateway still up reaches the same cleanup.
    sandboxes.forget();
    await cleanupSandbox(box);
    expectPairGone(pair);
    expect(isAlive(box.reaper.pid)).toBe(false);
    expect(fs.existsSync(box.home)).toBe(false);
  });

  it("SL-LEAK-2 start 를 Gateway 를 띄운 직후에 끊어도 — 래퍼·CLI 그룹이 사라지고 늦게 뜬 Gateway 도 reaper 가 거둔다", async () => {
    // Slow polling so this test sees the late pid file before the reaper signals it.
    const box = await sandboxes.make({ graceMs: COMMAND_TIMEOUT_MS, pollMs: 1_000 });
    // Cut once the Gateway wrapper stands in its own group, before the Gateway answers. The boot log is opened
    // before the spawn, so cutting on it could stop the CLI before any Gateway exists (T-1457).
    const start = await spongeWith(box, { cutWhen: detachedChildOf }, "gateway", "start");
    expect(start.cut).toBe(true);
    expect(groupAlive(start.pgid)).toBe(false);

    box.reaper.handOff();
    // The orphaned Gateway still boots and names itself in the pid file.
    let pair: { gateway: number; wrapper: number | undefined } | undefined;
    await vi.waitFor(
      () => {
        pair ??= readPid(box) !== undefined ? gatewayPair(box) : undefined;
        expect(pair).toBeDefined();
      },
      { timeout: ORPHAN_GATEWAY_NAMED_TIMEOUT_MS, interval: 20 },
    );
    // The reaper signals it while still watching — nothing here signals the Gateway.
    await vi.waitFor(() => expect(isAlive(pair!.gateway)).toBe(false), { timeout: REAPER_KILL_TIMEOUT_MS, interval: 100 });
    // Seen: end the watch instead of sitting out the whole grace period.
    const report = await box.reaper.release();
    expect(report.killed).toContain(pair!.gateway);
    expectPairGone(pair!);
    expect(fs.existsSync(box.dataDir)).toBe(false);
  }, SL_LEAK_2_TIMEOUT_MS);

  it("SL-LEAK-3 주인(워커)이 SIGKILL 로 죽으면 — afterEach 없이도 reaper 가 Gateway·래퍼를 끄고 폴더를 지운다", async () => {
    // A stand-in for the vitest worker: killing the real worker would end this test run.
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
    try {
      const box = await sandboxes.make({ ownerPid: owner.pid!, graceMs: 3_000 });
      const start = await sponge(box, "gateway", "start");
      expect(start.status, `${start.stderr}\n${bootLogTail(box)}`).toBe(0);
      await expectServing(box);
      const pair = gatewayPair(box);

      owner.kill("SIGKILL");
      const report = await box.reaper.exited;
      expect(report.killed).toContain(pair.gateway);
      expectPairGone(pair);
      expect(fs.existsSync(box.dataDir)).toBe(false);
      expect(fs.existsSync(box.home)).toBe(false);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    }
  });
});
