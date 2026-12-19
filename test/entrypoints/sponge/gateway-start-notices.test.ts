/**
 * T-1572 — `startGatewayWithNotices`: Gateway 를 띄우고 설정 파손·부트 로그 없음·실패 안내를 내는 한 함수를
 * `sponge chat`·`gateway start|restart`·`sponge project new` 가 같이 쓴다. 이전 Gateway 종료 줄은 `gateway start|restart` 만 낸다.
 * T-1596 — `gateway install`·`sponge setup` 도 같은 함수를 거치고, 실패를 자기 문구로 말하는 선택(`reportFailure`)을 준다.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ensureCompatibleGateway,
  formatEnsureFailure,
  handleGatewayCommand,
  startGatewayWithNotices,
  type GatewayCommandDeps,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { runChatFlow } from "../../../src/entrypoints/sponge/commands/chat.js";
import { createProjectViaGateway, runProjectNew, type ProjectNewDeps } from "../../../src/entrypoints/sponge/commands/project.js";
import { harness, sideEffects, type Harness, type World } from "./gateway-world.js";

const P = 4101;
const NOTICE = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";
const IDLE: GatewayStatusQuery = { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } };

const CORRUPT = `[sponge] ⚠ ${NOTICE}\n`;
const NO_BOOT_LOG = "[sponge] 부트 로그를 남기지 못했습니다 (EACCES) — Gateway는 정상적으로 시작됩니다.\n";
const STOPPED = `[sponge] Gateway 종료 (pid ${String(P)}).\n`;

const W1: Partial<World> = { pid: P };
const W3: Partial<World> = { childExitsAfterMs: 300, upDelayMs: 300 };
const W4: Partial<World> = {};
const W7: Partial<World> = { pid: P, query: IDLE, queryAfterLaunch: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [] } } };
const W8: Partial<World> = { ...W7, ...W3 };
const W9: Partial<World> = { pid: P, query: IDLE, comesUp: false };

const FAILURES: ReadonlyArray<readonly [string, Partial<World>]> = [
  ["W9", W9],
  ["W10", { pid: P, query: IDLE }],
  ["F1", { pid: P, query: { ...IDLE, activity: { activeRuns: 1, clients: 0 } } }],
  ["F2", { responderPid: 4202 }],
  ["F3", { portTaken: true }],
  ["F4", { pid: P, silent: true }],
  ["F5", { spawnThrows: true }],
];

/** 세계 하나 — 모든 출력이 `log` 한 배열에 시간순으로 쌓인다. `noBootLog` 면 띄운 Gateway의 부트 로그가 열리지 않는다. */
function build(world: Partial<World>, options: { noBootLog?: boolean } = {}): { h: Harness; gateway: GatewayCommandDeps; log: string[] } {
  const h = harness({ ...world });
  const log: string[] = [];
  const spawn = h.deps.spawnDetached;
  const gateway: GatewayCommandDeps = {
    ...h.deps,
    ...(options.noBootLog
      ? {
          spawnDetached: () => {
            const child = spawn();
            return child ? { ...child, bootLog: { unavailable: "EACCES" } } : child;
          },
        }
      : {}),
    stdout: (text) => void log.push(`gw-out:${text}`),
    stderr: (text) => void log.push(`gw-err:${text}`),
  };
  return { h, gateway, log };
}

/** 설정 파손 + 부트 로그 없음. */
const both = (world: Partial<World>) => build({ ...world, corruptConfigNotice: NOTICE }, { noBootLog: true });

function projectDeps(gateway: GatewayCommandDeps, log: string[]): ProjectNewDeps {
  return {
    gateway,
    submitViaGateway: async (params) => {
      log.push("rpc");
      return params.name;
    },
    stdout: (text) => void log.push(`cmd-out:${text}`),
    stderr: (text) => void log.push(`cmd-err:${text}`),
  };
}

function chat(gateway: GatewayCommandDeps, log: string[]): Promise<number> {
  return runChatFlow({
    gateway,
    // T-1849: the connection line goes to the CLI screen, not stderr — recorded as what the CLI was handed.
    runCli: async (notices) => {
      for (const notice of notices) log.push(`cli-notice:${notice.text}`);
      log.push("cli");
      return 7;
    },
    stderr: (text) => void log.push(`cmd-err:${text}`),
  });
}

const includes = (part: string) => expect.stringContaining(part) as unknown as string;
const count = (log: string[], entry: string): number => log.filter((line) => line === entry).length;

/** 실패하는 세계의 안내 — 같은 세계를 새로 만들어 얻는다(부트 로그를 못 연 세계는 안내 문구도 다르다). */
async function failureNotice(world: Partial<World>, options: { noBootLog?: boolean } = {}): Promise<string> {
  const { gateway } = build(world, options);
  const result = await ensureCompatibleGateway(gateway);
  if (result.status !== "blocked" && result.status !== "failed" && result.status !== "incompatible") {
    throw new Error(`실패 세계가 아니다 (${result.status})`);
  }
  return formatEnsureFailure(gateway, result);
}

describe("T-1572 startGatewayWithNotices — 함수 계약", () => {
  function output(log: string[]) {
    return {
      stderr: (text: string) => void log.push(`err:${text}`),
      onReplaced: (pid: number) => void log.push(`replaced:${String(pid)}`),
    };
  }

  it("U1 기동을 시도하지 않았다고 하면(undefined) 아무것도 내지 않는다", async () => {
    const { gateway, log } = both({});
    const start = vi.fn(async () => undefined);
    expect(await startGatewayWithNotices(gateway, output(log), start)).toBeUndefined();
    expect(log).toEqual([]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["W1", W1, "already", 0],
    ["W3", W3, "joined", 0],
    ["W4", W4, "started", 0],
    ["W7", W7, "started", 1],
    ["W8", W8, "joined", 1],
  ] as const)("U2 %s 응답하는 결과를 돌려주고 교체일 때만 onReplaced", async (_id, world, status, replaced) => {
    const { gateway, log } = build(world);
    const reachable = await startGatewayWithNotices(gateway, output(log), () => ensureCompatibleGateway(gateway));
    expect(reachable?.status).toBe(status);
    expect(count(log, `replaced:${String(P)}`)).toBe(replaced);
  });

  it.each(FAILURES)("U3 %s 실패는 안내 한 번과 undefined", async (_id, world) => {
    const { gateway, log } = build(world, { noBootLog: true });
    expect(await startGatewayWithNotices(gateway, output(log), () => ensureCompatibleGateway(gateway))).toBeUndefined();
    expect(count(log, `err:${await failureNotice(world, { noBootLog: true })}`)).toBe(1);
    expect(log).not.toContain(`err:${NO_BOOT_LOG}`);
  });

  it("U4 순서 — 기동 → 설정 파손 → 교체 → 부트 로그 없음", async () => {
    const { gateway, log } = both(W7);
    await startGatewayWithNotices(gateway, output(log), async () => {
      const result = await ensureCompatibleGateway(gateway);
      log.push("start-done");
      return result;
    });
    expect(log).toEqual(["start-done", `err:${CORRUPT}`, `replaced:${String(P)}`, `err:${NO_BOOT_LOG}`]);
  });

  it("U5 onReplaced 를 주지 않으면 종료 줄이 없다", async () => {
    const { gateway, log } = build(W7);
    const reachable = await startGatewayWithNotices(gateway, { stderr: (text) => void log.push(`err:${text}`) }, () =>
      ensureCompatibleGateway(gateway),
    );
    expect(reachable?.status).toBe("started");
    expect(log.join("")).not.toContain("Gateway 종료 (pid");
  });
});

describe("T-1572 gateway start|restart", () => {
  it("G1 start — 교체 진행 → 파손 → 종료 → 부트 → 성공", async () => {
    const { gateway, log } = both(W7);
    expect(await handleGatewayCommand(["start"], gateway)).toBe(0);
    expect(log).toEqual([
      includes("지금 버전으로 다시 시작합니다"),
      `gw-err:${CORRUPT}`,
      `gw-out:${STOPPED}`,
      `gw-err:${NO_BOOT_LOG}`,
      includes("시작했습니다 (pid 200)"),
    ]);
  });

  it("G2 restart — 종료 → 파손 → 부트 → 성공", async () => {
    const { gateway, log } = both(W1);
    expect(await handleGatewayCommand(["restart"], gateway)).toBe(0);
    expect(log).toEqual([`gw-out:${STOPPED}`, `gw-err:${CORRUPT}`, `gw-err:${NO_BOOT_LOG}`, includes("시작했습니다 (pid 200)")]);
  });

  it("G3 restart — 이전 Gateway 가 안 내려가면 그 문구만", async () => {
    const { h, gateway, log } = both({ pid: P, diesOnStop: false });
    expect(await handleGatewayCommand(["restart"], gateway)).toBe(1);
    expect(log).toEqual([includes("종료되지 않았습니다 — 다시 시작하지 않습니다")]);
    expect(log[0]?.startsWith("gw-err:")).toBe(true);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`]);
  });

  it("G4 restart — 기동이 실패하면 종료 → 파손 → 실패 안내", async () => {
    const { gateway, log } = build({ pid: P, spawnThrows: true, corruptConfigNotice: NOTICE });
    expect(await handleGatewayCommand(["restart"], gateway)).toBe(1);
    expect(log).toEqual([`gw-out:${STOPPED}`, `gw-err:${CORRUPT}`, includes("Gateway를 띄우지 못했습니다")]);
  });

  it("G5 restart — 포트를 남이 쓰면 파손 → 실패 안내", async () => {
    const { gateway, log } = build({ portTaken: true, corruptConfigNotice: NOTICE });
    expect(await handleGatewayCommand(["restart"], gateway)).toBe(1);
    expect(log).toEqual([`gw-err:${CORRUPT}`, includes("다른 프로그램이 쓰고 있습니다")]);
  });
});

describe("T-1572 sponge chat·project new", () => {
  it("C1 chat — 파손 → 부트 → 시작 줄 → CLI, 안내는 명령의 stderr 로", async () => {
    const { gateway, log } = both(W4);
    expect(await chat(gateway, log)).toBe(7);
    expect(log.slice(0, 5)).toEqual([
      includes("Gateway 시작 중"),
      `cmd-err:${CORRUPT}`,
      `cmd-err:${NO_BOOT_LOG}`,
      includes("Gateway 시작함"),
      "cli",
    ]);
    expect(log.filter((line) => line.startsWith("gw-"))).toEqual([]);
  });

  it("P1 project new — 교체 진행 → 파손 → 부트 → 시작 줄 → RPC, 종료 줄 없음", async () => {
    const { gateway, log } = both(W7);
    expect(await runProjectNew(["new", "alpha"], projectDeps(gateway, log))).toBe(0);
    expect(log).toEqual([
      includes("지금 버전으로 다시 시작합니다"),
      `cmd-err:${CORRUPT}`,
      `cmd-err:${NO_BOOT_LOG}`,
      includes("Gateway 시작함"),
      "rpc",
      includes("프로젝트를 만들었어요"),
    ]);
  });

  const COMMANDS: ReadonlyArray<readonly [string, (gateway: GatewayCommandDeps, log: string[]) => Promise<number>]> = [
    ["start", (gateway) => handleGatewayCommand(["start"], gateway)],
    ["chat", chat],
    ["project new", (gateway, log) => runProjectNew(["new", "alpha"], projectDeps(gateway, log))],
  ];

  describe.each(COMMANDS)("J1·X1 %s", (_name, run) => {
    it.each([
      ["W3", W3],
      ["W8", W8],
    ] as const)("J1 %s — 붙은 기동에는 부트 줄이 없다", async (_id, world) => {
      const { gateway, log } = build(world, { noBootLog: true });
      await run(gateway, log);
      expect(log.join("")).not.toContain("EACCES");
    });

    it("X1 — 실패한 기동에는 '정상적으로 시작됩니다' 가 없다", async () => {
      const { gateway, log } = build(W9, { noBootLog: true });
      expect(await run(gateway, log)).toBe(1);
      const text = log.join("");
      expect(text).not.toContain("정상적으로 시작됩니다");
      expect(text.split(await failureNotice(W9, { noBootLog: true })).length - 1).toBe(1);
    });
  });

  it("P2 chat 첫 프로젝트 흐름 — 생성과 뒤이은 chat 이 각각 파손 줄을, 부트 줄은 띄운 쪽만", async () => {
    const { gateway, log } = both(W4);
    expect(await createProjectViaGateway(projectDeps(gateway, log), { name: "alpha" })).toBe("alpha");
    await chat(gateway, log);
    const rpc = log.indexOf("rpc");
    const cli = log.indexOf("cli");
    const at = (entry: string): number[] => log.flatMap((line, index) => (line === entry ? [index] : []));
    const corrupt = at(`cmd-err:${CORRUPT}`);
    expect(corrupt).toHaveLength(2);
    expect(corrupt[0]).toBeLessThan(rpc);
    expect(corrupt[1]).toBeGreaterThan(rpc);
    expect(corrupt[1]).toBeLessThan(cli);
    const noBootLog = at(`cmd-err:${NO_BOOT_LOG}`);
    expect(noBootLog).toHaveLength(1);
    expect(noBootLog[0]).toBeLessThan(rpc);
  });

  it("P3 생성 함수 — 기동이 실패하면 파손 → 실패 안내, RPC 없음", async () => {
    const world: Partial<World> = { portTaken: true };
    const { gateway, log } = build({ ...world, corruptConfigNotice: NOTICE });
    expect(await createProjectViaGateway(projectDeps(gateway, log), { name: "alpha" })).toBeUndefined();
    expect(log).toEqual([`cmd-err:${CORRUPT}`, `cmd-err:${await failureNotice(world)}`]);
  });
});

describe("T-1596 startGatewayWithNotices — 실패를 자기 문구로 말하는 명령 (reportFailure)", () => {
  function output(log: string[]) {
    const reportFailure = vi.fn(() => void log.push("report"));
    return { reportFailure, stderr: (text: string) => void log.push(`err:${text}`) };
  }

  it("T-1596 F1 실패면 파손 줄 뒤에 formatEnsureFailure 문구 대신 reportFailure 를 한 번 부른다", async () => {
    const { gateway, log } = build({ portTaken: true, corruptConfigNotice: NOTICE });
    const out = output(log);
    expect(await startGatewayWithNotices(gateway, out, () => ensureCompatibleGateway(gateway))).toBeUndefined();
    expect(log).toEqual([`err:${CORRUPT}`, "report"]);
    expect(out.reportFailure.mock.calls).toEqual([[]]);
  });

  it("T-1596 F2 성공하면 부르지 않고 파손·부트 로그 줄은 그대로 낸다", async () => {
    const { gateway, log } = both(W4);
    const out = output(log);
    expect((await startGatewayWithNotices(gateway, out, () => ensureCompatibleGateway(gateway)))?.status).toBe("started");
    expect(log).toEqual([`err:${CORRUPT}`, `err:${NO_BOOT_LOG}`]);
    expect(out.reportFailure).not.toHaveBeenCalled();
  });

  it("T-1596 F3 기동을 시도하지 않았으면 부르지 않고 아무것도 내지 않는다", async () => {
    const { gateway, log } = both({});
    const out = output(log);
    expect(await startGatewayWithNotices(gateway, out, async () => undefined)).toBeUndefined();
    expect(log).toEqual([]);
    expect(out.reportFailure).not.toHaveBeenCalled();
  });

  it("T-1596 F4 부트 로그를 못 연 실패에도 stderr 에는 파손 줄뿐이다", async () => {
    const { gateway, log } = both(W9);
    const out = output(log);
    await startGatewayWithNotices(gateway, out, () => ensureCompatibleGateway(gateway));
    expect(log.filter((line) => line.startsWith("err:"))).toEqual([`err:${CORRUPT}`]);
    expect(log.join("")).not.toContain("정상적으로 시작됩니다");
    expect(out.reportFailure).toHaveBeenCalledTimes(1);
  });
});
