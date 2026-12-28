import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, it, expect } from "vitest";
import { runChatCli } from "../../../src/entrypoints/sponge/commands/chat-cli.js";
import { runChatFlow, type ChatFlowDeps } from "../../../src/entrypoints/sponge/commands/chat.js";
import type { ChatConnectNotice } from "../../../src/contracts/channels/chat-connect-notices.js";
import {
  formatChatExitLine,
  formatChannelPollingWarnings,
  formatStoreWriteErrorWarnings,
  type GatewayCommandDeps,
  type GatewayCommandManager,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import type { KeepAliveReason } from "../../../src/contracts/gateway/payloads.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";

const KO = spongeText("ko");

const okQuery = (keepAlive: KeepAliveReason[], pid = 99): GatewayStatusQuery => ({
  kind: "ok",
  status: { uptime: 5, activeSessions: 0, pid, keepAlive },
});

interface Options {
  installed?: boolean;
  /** 이 데이터 디렉토리의 Gateway가 떠서 응답하고 있다. */
  up?: boolean;
  comesUp?: boolean;
  cliCode?: number;
  query?: GatewayStatusQuery;
  start?: GatewayCommandManager["start"];
  /** pid 파일의 프로세스는 살아 있는데 응답이 없다. `answersAfterMs` 뒤에 답하기 시작한다. */
  unresponsivePid?: number;
  answersAfterMs?: number;
  /** pid 파일 없이 이 pid가 `status`에 답한다 — 남의 Gateway. */
  foreignPid?: number;
  /** Gateway가 아닌 프로그램이 포트를 쓴다. */
  portTaken?: boolean;
  /** 띄운 래퍼가 곧바로 끝난다. */
  childExits?: boolean;
  bootLogTail?: string[];
  /** 띄운 Gateway 가 gateway.log 에 아무것도 쓰지 않는다(T-204 조용한 시작). */
  quietStart?: boolean;
  /** 설정 파일이 파손됐을 때의 안내 한 줄. */
  corruptConfig?: string;
  /** 붙기 전 판정에서 다른 빌드의 Gateway 로 답한다 — 한 번 종료(sigterm)되면 다시 뜬 것은 지금 빌드다. */
  oldBuild?: GatewayStatusQuery;
}

const GATEWAY_PID = 4242;
const LOG = "/home/u/.sponge/gateway.log";
const BOOT_LOG = "/home/u/.sponge/gateway-boot.log";

function harness(options: Options = {}) {
  /** 일어난 일의 순서 — stderr 줄도 `err:` 접두로 함께 기록한다. 붙기 전의 판정용 조회는 `reads`에 따로 적는다. */
  const events: string[] = [];
  const reads: string[] = [];
  const err: string[] = [];
  /** `runCli` 가 받은 접속 줄 — T-1849 뒤로 접속 줄·경고는 stderr 가 아니라 여기(CLI 화면)로만 간다. */
  const handed: ChatConnectNotice[] = [];
  let clock = 0;
  let cliRan = false;
  let pid: number | undefined = options.up ? GATEWAY_PID : options.unresponsivePid;
  let launchedAt: number | undefined;
  let stopped = false;
  const answering = (): boolean => {
    if (options.unresponsivePid !== undefined) return options.answersAfterMs !== undefined && clock >= options.answersAfterMs;
    return pid !== undefined;
  };
  const settle = (): void => {
    if (launchedAt !== undefined && (options.comesUp ?? true) && !options.childExits) pid = GATEWAY_PID;
  };
  const gateway: GatewayCommandDeps = {
    text: KO,
    manager: {
      status: async () => ({
        ok: true,
        value: { status: "ok", installed: options.installed ?? false, running: false, definitionPath: "/p" },
      }),
      start:
        options.start ??
        (async () => {
          events.push("service-start");
          launchedAt = clock;
          return { ok: true, value: { status: "started", definitionPath: "/p" } };
        }),
      install: async () => ({ ok: true, value: { status: "installed", definitionPath: "/p" } }),
      uninstall: async () => ({ ok: true, value: { status: "not-installed" } }),
      availability: async () => ({ available: true }),
      // `sponge chat` never reads the definition file (T-1286) — recorded so a test can prove it.
      definitionFreshness: () => {
        events.push("definition-read");
        return "current";
      },
    },
    platform: "darwin",
    env: { PATH: "/p", PORT: "3555" },
    homeDir: "/home/u",
    nodePath: "/node",
    spongeBinPath: "/sponge/bin/sponge.js",
    gatewayLogPath: LOG,
    bootLogPath: BOOT_LOG,
    readBootLogTail: () => options.bootLogTail ?? [],
    // A launched Gateway writes its first log line at once; the quiet start is set up per test (T-204).
    gatewayLogSize: () => (launchedAt !== undefined && !(options.quietStart ?? false) ? 120 : 0),
    loadAverage: () => undefined,
    readProcess: () => {
      settle();
      return pid !== undefined ? { running: true, pid } : { running: false };
    },
    isPortOpen: async () => {
      settle();
      return pid !== undefined || options.foreignPid !== undefined || (options.portTaken ?? false);
    },
    stopProcess: () => {
      if (pid === undefined) return { ok: false, reason: "not-running" };
      events.push(`sigterm:${String(pid)}`);
      const stoppedPid = pid;
      pid = undefined;
      stopped = true;
      return { ok: true, pid: stoppedPid };
    },
    queryStatus: async () => {
      // 붙기 전의 조회는 판정이고, CLI가 끝난 뒤의 조회가 종료 문구용이다.
      (cliRan ? events : reads).push("rpc-status");
      settle();
      if (cliRan) return options.query ?? okQuery([{ kind: "cron", jobs: 1 }]);
      if (options.foreignPid !== undefined) return okQuery([], options.foreignPid);
      if (!answering()) return { kind: "unreachable" };
      if (options.oldBuild !== undefined && !stopped) return options.oldBuild;
      // `query` 가 ok 가 아니면 "CLI가 도는 동안 바뀌었다"(꺼짐·다른 빌드)다 — 붙을 때는 답하고 있었다.
      const query = options.query?.kind === "ok" ? options.query : okQuery([{ kind: "cron", jobs: 1 }]);
      return query.kind === "ok" ? { kind: "ok", status: { ...query.status, pid: pid! } } : query;
    },
    spawnDetached: () => {
      events.push("spawn");
      launchedAt = clock;
      return {
        hasExited: () => options.childExits ?? false,
        kill: () => void events.push("kill"),
        bootLog: { path: BOOT_LOG },
      };
    },
    waitUntilUp: async () => pid !== undefined,
    waitUntilStopped: async () => true,
    corruptConfigNotice: async () => options.corruptConfig,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    stdout: () => undefined,
    screen: {},
    stderr: () => undefined,
  };
  const deps: ChatFlowDeps = {
    gateway,
    runCli: async (notices) => {
      events.push("cli");
      handed.push(...notices);
      cliRan = true;
      return options.cliCode ?? 0;
    },
    stderr: (text) => {
      err.push(text);
      events.push(`err:${text.trim()}`);
    },
  };
  /** 넘긴 줄을 줄바꿈으로 이은 글 — stderr(`err`) 와 같은 모양으로 단언한다. */
  const shown = (): string => handed.map((n) => `${n.text}\n`).join("");
  return { deps, events, reads, err, handed, shown, elapsed: () => clock };
}

const before = (events: string[], marker: string) => events.slice(0, events.indexOf(marker));

describe("sponge chat — 파손된 설정 안내", () => {
  const NOTICE = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";

  it("설정이 파손됐으면 CLI를 띄우기 전에 한 줄 알리고 그대로 붙는다", async () => {
    for (const up of [true, false]) {
      const h = harness({ up, corruptConfig: NOTICE });
      expect(await runChatFlow(h.deps)).toBe(0);
      expect(before(h.events, "cli")).toContain(`err:[sponge] ⚠ ${NOTICE}`);
      expect(h.events).toContain("cli");
    }
  });

  it("기동이 실패해도 알린다 — 깨진 설정이 원인일 수 있다", async () => {
    const h = harness({ childExits: true, corruptConfig: NOTICE });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.err.join("")).toContain(NOTICE);
    expect(h.events).not.toContain("cli");
  });

  it("설정이 정상이면 아무 말도 하지 않는다", async () => {
    const h = harness({ up: true });
    await runChatFlow(h.deps);
    expect(h.err.join("")).not.toContain("설정 파일");
  });
});

describe("sponge chat — 시작 문구와 기동 (D7)", () => {
  it("U-61 꺼져 있고 상시 모드면 서비스를 시작하고 직접 띄우지 않는다", async () => {
    const h = harness({ installed: true });
    await runChatFlow(h.deps);
    expect(before(h.events, "cli")).toEqual(["service-start"]);
    expect(h.handed[0]).toEqual({ text: "[sponge] Gateway 서비스를 시작했습니다 (상시 모드)", severity: "info" });
    expect(h.events).not.toContain("spawn");
  });

  it("C1 상시 모드여도 sponge chat 은 서비스 정의 파일을 읽지 않는다 (T-1286 — status 만 읽는다)", async () => {
    for (const options of [{ installed: true }, { installed: true, up: true }] as Options[]) {
      const h = harness(options);
      await runChatFlow(h.deps);
      expect(h.events).not.toContain("definition-read");
    }
  });

  it("U-62 꺼져 있고 세션 모드면 detached로 띄운다", async () => {
    const h = harness();
    await runChatFlow(h.deps);
    const pre = before(h.events, "cli");
    expect(pre.filter((e) => e === "spawn")).toHaveLength(1);
    expect(pre).not.toContain("service-start");
    expect(pre.at(-1)).toBe("spawn");
    expect(h.handed[0]).toEqual({ text: "[sponge] Gateway 시작함 (세션 모드)", severity: "info" });
  });

  it("U-63 T-1849 시작 줄(연결됨·시작함·서비스를 시작했습니다)은 stderr 에 없고 CLI 에 넘긴 목록의 첫 info 줄이다", async () => {
    for (const options of [{ up: true }, { installed: true }, {}] as Options[]) {
      const h = harness(options);
      await runChatFlow(h.deps);
      expect(h.events.some((e) => e.startsWith("err:[sponge] Gateway") && e.includes("모드)"))).toBe(false);
      expect(h.handed[0]!.severity).toBe("info");
      expect(h.handed[0]!.text).toMatch(/^\[sponge\] Gateway .*모드\)$/);
    }
  });

  it("U-64 상시 모드에서 서비스 시작이 실패하면 CLI를 띄우지 않고 실패한다", async () => {
    const failures: Array<GatewayCommandManager["start"]> = [
      async () => ({ ok: false, error: "launchctl kickstart 실패: boom" }),
      async () => ({ ok: true, value: { status: "not-installed" } }),
    ];
    for (const start of failures) {
      const h = harness({ installed: true, start });
      expect(await runChatFlow(h.deps)).toBe(1);
      expect(h.events).not.toContain("cli");
      expect(h.events).not.toContain("spawn");
      expect(h.err.join("")).toContain("서비스 시작 실패");
    }
  });

  it("세션 모드에서 Gateway가 뜨지 않으면 띄운 프로세스를 정리하고 실패한다", async () => {
    const h = harness({ comesUp: false });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events).toContain("kill");
    expect(h.events).not.toContain("cli");
  });
});

describe("sponge chat — 종료 문구 (D4)", () => {
  const exitLines = (err: string[]) => err.slice(err.findIndex((t) => t.includes("모드)")) + 1);

  it("U-65 사유가 없으면 종료로 단정하지 않는 한 줄이고 RPC는 한 번이다", async () => {
    const h = harness({ up: true, query: okQuery([]) });
    await runChatFlow(h.deps);
    // 다른 창의 CLI가 붙어 있으면 Gateway는 꺼지지 않는다 — "종료되었습니다"라고 말하지 않는다.
    expect(exitLines(h.err)).toEqual([
      "[sponge] Gateway에 남은 상주 사유가 없습니다 — 붙어 있는 CLI가 없으면 곧 종료됩니다.\n",
    ]);
    expect(h.events.filter((e) => e === "rpc-status")).toHaveLength(1);
    expect(h.events.indexOf("rpc-status")).toBeGreaterThan(h.events.indexOf("cli"));
  });

  it("U-66 사유가 있으면 한 줄에 pid·사유·끄는 명령이 들어간다", async () => {
    const h = harness({ up: true, query: okQuery([{ kind: "telegram" }, { kind: "cron", jobs: 1 }], 4321) });
    await runChatFlow(h.deps);
    const [line, ...rest] = exitLines(h.err);
    expect(rest).toEqual([]);
    expect(line!.match(/\n/g)).toHaveLength(1);
    expect(line).toContain("pid 4321");
    expect(line).toContain("Telegram 채널");
    expect(line).toContain("예약 1건");
    expect(line).toContain("sponge gateway stop");
  });

  it("U-67 RPC가 실패하면 '종료'로 읽는다", async () => {
    const h = harness({ up: true, query: { kind: "unreachable" } });
    await runChatFlow(h.deps);
    expect(exitLines(h.err)).toEqual(["[sponge] Gateway가 종료되었습니다.\n"]);
  });

  it("U-68 CLI가 비0으로 끝나도 문구는 나오고 그 코드를 그대로 돌려준다", async () => {
    const h = harness({ up: true, cliCode: 3 });
    expect(await runChatFlow(h.deps)).toBe(3);
    expect(exitLines(h.err)).toHaveLength(1);
  });

  it("T-2357 CS-9 CLI 를 띄우지 못해도 이유 뒤에 종료 문구가 한 번 나오고 코드는 1", async () => {
    const h = harness({ up: true });
    const deps: ChatFlowDeps = {
      ...h.deps,
      runCli: async (notices) => {
        await h.deps.runCli(notices);
        const child = new EventEmitter();
        process.nextTick(() => child.emit("error", new Error("spawn node EMFILE")));
        return runChatCli(() => child as unknown as ChildProcess, {
          notices,
          stderr: h.deps.stderr,
          text: KO.chat.cliStartFailed,
        });
      },
    };
    expect(await runChatFlow(deps)).toBe(1);
    const failed = h.err.indexOf(KO.chat.cliStartFailed("spawn node EMFILE"));
    const connected = h.err.findIndex((t) => t.includes("모드)"));
    expect(connected).toBeGreaterThan(-1);
    expect(failed).toBeGreaterThan(connected);
    expect(h.err.slice(failed + 1)).toEqual([formatChatExitLine(KO.gateway, await h.deps.gateway.queryStatus())]);
  });

  it("D8 버전이 다른 Gateway는 종료로 읽지 않고 restart를 안내한다", () => {
    const line = formatChatExitLine(KO.gateway, { kind: "incompatible" });
    expect(line).toContain("실행 중");
    expect(line).toContain("sponge gateway restart");
    expect(line).not.toContain("종료되었습니다");
  });

  it("V-94 새 사유도 한 줄에 사유와 끄는 명령이 들어간다", () => {
    for (const reasons of [
      [{ kind: "service" }],
      [{ kind: "run", runs: 1 }],
      [{ kind: "cron", jobs: 1 }, { kind: "run", runs: 1 }],
    ] as KeepAliveReason[][]) {
      const line = formatChatExitLine(KO.gateway, okQuery(reasons));
      expect(line.match(/\n/g)).toHaveLength(1);
      expect(line).toContain("sponge gateway stop");
    }
  });

  it("사유 다섯 종류의 표시 문구", () => {
    const line = formatChatExitLine(KO.gateway, 
      okQuery([
        { kind: "service" },
        { kind: "telegram" },
        { kind: "cron", jobs: 2 },
        { kind: "run", runs: 1 },
        { kind: "maintenance", jobs: 3 },
      ]),
    );
    expect(line).toContain("상시 모드 (OS 서비스) · Telegram 채널 · 예약 2건 · 실행 중인 작업 1건 · 시스템 작업 진행 중 3건");
  });

  it("V-92 CLI가 끝난 뒤 응답이 다른 빌드(해석 불가)면 종료가 아니라 버전 불일치 한 줄이고 RPC는 한 번이다", async () => {
    const h = harness({ up: true, query: { kind: "incompatible" } });
    await runChatFlow(h.deps);
    expect(exitLines(h.err)).toHaveLength(1);
    expect(exitLines(h.err)[0]).toContain("sponge gateway restart");
    expect(exitLines(h.err)[0]).not.toContain("종료되었습니다");
    expect(h.events.filter((e) => e === "rpc-status")).toHaveLength(1);
  });
});

describe("세션 모드 기동 env (D8 — 서비스 표지를 물려주지 않는다)", () => {
  it("V-97 셸에 표지가 있어도 세션 Gateway의 env에는 없고, 나머지는 그대로 넘어간다", async () => {
    const { sessionGatewayEnv } = await import("../../../src/entrypoints/sponge/commands/gateway-process.js");
    const env = sessionGatewayEnv({ PATH: "/p", PORT: "3999", SPONGE_GATEWAY_SERVICE: "1" }, "/work");
    expect(env).toEqual({ PATH: "/p", PORT: "3999", SPONGE_WORKING_DIR: "/work" });
    expect("SPONGE_GATEWAY_SERVICE" in env).toBe(false);
    expect(sessionGatewayEnv({ PATH: "/p" }, "/w")).toEqual({ PATH: "/p", SPONGE_WORKING_DIR: "/w" });
  });
});

describe("sponge chat — 판정과 기동 실패 (4단계 D1·D2·D3·D9)", () => {
  const preCli = (events: string[]) => (events.includes("cli") ? before(events, "cli") : events);

  it("T-83·T-84 떠서 응답하는 Gateway에는 '연결됨' 한 줄로 붙고 아무것도 띄우지 않는다", async () => {
    for (const [installed, label] of [[false, "세션 모드"], [true, "상시 모드"]] as Array<[boolean, string]>) {
      const h = harness({ up: true, installed, cliCode: 7 });
      expect(await runChatFlow(h.deps)).toBe(7);
      expect(before(h.events, "cli")).toEqual([]);
      expect(h.handed[0]!.text).toBe(`[sponge] Gateway 연결됨 (${label})`);
    }
  });

  // T-131 D4·D5: 버전이 다른 Gateway 에는 붙지 않는다(전에는 T-85 가 붙는 동작을 고정했다).
  it("T-85·C5-3 버전이 다른 Gateway가 유휴면 한 번 다시 띄우고 붙는다", async () => {
    const h = harness({ up: true, oldBuild: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } } });
    expect(await runChatFlow(h.deps)).toBe(0);
    expect(h.events.filter((e) => e.startsWith("sigterm:"))).toEqual([`sigterm:${String(GATEWAY_PID)}`]);
    expect(h.events.filter((e) => e === "spawn")).toHaveLength(1);
    expect(h.events).toContain("cli");
    expect(h.err.join("")).toContain("지금 버전으로 다시 시작합니다");
  });

  it.each([
    ["바쁨", { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 1, clients: 0 } }, "진행 중인 일이 있어"],
    ["모름", { kind: "incompatible", gatewayProtocol: 2 }, "알 수 없어"],
    ["해석 불가", { kind: "incompatible" }, "알 수 없어"],
  ] as Array<[string, GatewayStatusQuery, string]>)("C5-6 버전이 다른 Gateway가 %s이면 CLI를 띄우지 않고 안내 후 1", async (_name, oldBuild, phrase) => {
    const h = harness({ up: true, oldBuild });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events).not.toContain("cli");
    expect(h.events).not.toContain("spawn");
    expect(h.events.some((e) => e.startsWith("sigterm:"))).toBe(false);
    expect(h.err.join("")).toContain(phrase);
    expect(h.err.join("")).toContain("sponge gateway restart");
    expect(h.err.join("")).not.toContain("연결됨");
  });

  it.each([false, true])("T-86 D3 응답 없는 Gateway가 답하기 시작하면 붙는다 — 띄우지도 내리지도 않는다 (상시=%s)", async (installed) => {
    const h = harness({ installed, unresponsivePid: 51, answersAfterMs: 2_100 });
    expect(await runChatFlow(h.deps)).toBe(0);
    expect(preCli(h.events)).toEqual([]);
    expect(h.handed[0]!.text).toBe(`[sponge] Gateway 연결됨 (${installed ? "상시 모드" : "세션 모드"})`);
  });

  it("T-87 D3 응답 없는 Gateway가 15초 동안 답하지 않으면 CLI를 띄우지 않고 restart를 안내한다", async () => {
    const h = harness({ unresponsivePid: 51 });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events.filter((e) => !e.startsWith("err:"))).toEqual([]);
    const text = h.err.join("");
    expect(text).toContain("pid 51");
    expect(text).toContain("sponge gateway restart");
    expect(text).toContain(LOG);
  });

  it("T-88 D2 남의 Gateway가 답하면 붙지도 띄우지도 않고 거부한다", async () => {
    const h = harness({ foreignPid: 4202 });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events.filter((e) => !e.startsWith("err:"))).toEqual([]);
    const text = h.err.join("");
    expect(text).toContain("pid 4202");
    expect(text).toContain("이 데이터 디렉토리의 Gateway가 아닙니다");
    expect(text).toContain("kill 4202");
    expect(text).toContain("PORT");
    expect(text).not.toContain("연결됨");
  });

  it("T-89 F1 Gateway가 아닌 프로그램이 포트를 쓰면 '연결됨'이라 하지 않고 실패한다", async () => {
    const h = harness({ portTaken: true });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events.filter((e) => !e.startsWith("err:"))).toEqual([]);
    const text = h.err.join("");
    expect(text).toContain("3555");
    expect(text).toContain("Gateway가 아닌 다른 프로그램");
    expect(text).toContain("PORT");
    expect(text).not.toContain("연결됨");
  });

  it("T-90 꺼져 있으면 한 번 띄우고, 응답을 확인한 뒤에 CLI를 띄운다", async () => {
    const h = harness({ cliCode: 4 });
    expect(await runChatFlow(h.deps)).toBe(4);
    expect(before(h.events, "cli")).toEqual([
      "err:[sponge] Gateway 시작 중...",
      "spawn",
    ]);
    expect(h.handed[0]!.text).toBe("[sponge] Gateway 시작함 (세션 모드)");
    expect(h.reads.length).toBeGreaterThan(0);
  });

  it("T-92 D9·F2 띄운 것이 곧바로 끝나면 기다리지 않고, 부트 로그의 원인과 두 로그 경로를 보여준다", async () => {
    const cause = "[sponge] Gateway를 시작할 수 없습니다: 포트 3555을 이미 다른 프로세스가 쓰고 있습니다 (EADDRINUSE)";
    const h = harness({ childExits: true, bootLogTail: [cause] });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events).not.toContain("cli");
    expect(h.elapsed()).toBeLessThanOrEqual(300);
    const text = h.err.join("");
    expect(text).toContain(cause);
    expect(text).toContain(BOOT_LOG);
    expect(text).toContain(LOG);
    expect(text).not.toContain("API 키와 PORT를 확인하세요");
  });

  it("T-93 띄운 것이 15초 동안 답하지 않으면 정리하고 실패한다", async () => {
    const h = harness({ comesUp: false });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events.filter((e) => e === "kill")).toHaveLength(1);
    expect(h.events).not.toContain("cli");
    expect(h.err.join("")).toContain(BOOT_LOG);
    expect(h.err.join("")).toContain(LOG);
  });

  it("T-95 상시 모드에서 서비스는 시작됐는데 답이 없으면 끄지 않고 두 로그 경로를 알린다", async () => {
    const h = harness({ installed: true, comesUp: false });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events.filter((e) => !e.startsWith("err:"))).toEqual(["service-start"]);
    expect(h.err.join("")).toContain("/home/u/.sponge/logs/daemon.log");
    expect(h.err.join("")).toContain(LOG);
  });

  it("PW-40·PW-41 접속 안내에 gateway status 와 같은 폴링 경고 줄이 한 번, 정상이면 없다", async () => {
    const channels = { telegram: { polling: "failed" as const, restarts: 3 } };
    const bad = harness({ up: true, query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], channels } } });
    await runChatFlow(bad.deps);
    const expected = formatChannelPollingWarnings(KO.gateway, channels, LOG)[0]!;
    expect(bad.shown().split(expected)).toHaveLength(2);
    expect(bad.shown()).toContain("Gateway 연결됨");
    expect(bad.err.join("")).not.toContain(expected);

    const good = harness({ up: true });
    await runChatFlow(good.deps);
    expect(good.shown()).not.toContain("폴링");
    expect(good.err.join("")).not.toContain("폴링");
  });

  it("T-1520 접속 안내에 프로젝트 목록을 못 읽었다는 경고 줄이 한 번(CLI 데이터 폴더의 경로), 정상이면 없다", async () => {
    const bad = harness({
      up: true,
      query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], projectRegistryUnreadable: true } },
    });
    await runChatFlow(bad.deps);
    const expected = KO.gateway.status.projectRegistryUnreadable("/home/u/.sponge/state/projects.json");
    expect(bad.shown().split(expected)).toHaveLength(2);
    expect(bad.err.join("")).not.toContain(expected);

    const good = harness({ up: true });
    await runChatFlow(good.deps);
    expect(good.shown()).not.toContain("projects.json");
    expect(good.err.join("")).not.toContain("projects.json");
  });

  it("T-1760 CL-2·CL-3·CL-4 접속 안내에 채널의 기동 알림과 같은 문장이 프로젝트 목록 경고 다음에 한 번, 정상이면 없다 — ko·en", async () => {
    const newerFormatFiles = [
      { path: "/s/skill-approvals.json", kind: "version" as const, consequence: "project_skills_off" as const },
      { path: "/s/projects.json", kind: "fields" as const },
      { path: "/s/cron.json", kind: "older" as const },
    ];
    for (const locale of ["ko", "en"] as const) {
      const text = spongeText(locale);
      const bad = harness({
        up: true,
        query: {
          kind: "ok",
          status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], projectRegistryUnreadable: true, newerFormatFiles },
        },
      });
      await runChatFlow({ ...bad.deps, gateway: { ...bad.deps.gateway, text } });
      const notice = gatewayText(locale).newerFormatFiles(
        newerFormatFiles.map(({ path, kind, consequence }) => ({ path, newer: { kind }, ...(consequence ? { consequence } : {}) })),
      );
      const registry = text.gateway.status.projectRegistryUnreadable("/home/u/.sponge/state/projects.json");
      expect(bad.shown().split(notice)).toHaveLength(2);
      expect(bad.shown().split(`${registry}\n${notice}\n`)).toHaveLength(2);
      expect(bad.err.join("")).not.toContain(notice);
    }

    const good = harness({ up: true });
    await runChatFlow(good.deps);
    expect(good.shown()).not.toContain("읽기 전용");
    expect(good.err.join("")).not.toContain("읽기 전용");
  });

  it("SW-51 접속 안내에 세션 파일 쓰기 실패 경고가 한 줄(있는 칸만), 정상이면 없다 (T-1544)", async () => {
    const bad = harness({
      up: true,
      query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], sessionStoreWriteErrors: 1 } },
    });
    await runChatFlow(bad.deps);
    const expected = formatStoreWriteErrorWarnings(KO.gateway, { sessionStoreWriteErrors: 1 }, LOG)[0]!;
    expect(bad.shown().split(expected)).toHaveLength(2);
    expect(bad.err.join("")).not.toContain(expected);
    const transcriptLine = formatStoreWriteErrorWarnings(KO.gateway, { transcriptWriteErrors: 1 }, LOG)[0]!;
    expect(bad.shown()).not.toContain(transcriptLine);

    const good = harness({ up: true });
    await runChatFlow(good.deps);
    expect(good.shown()).not.toContain(expected);
    expect(good.err.join("")).not.toContain(expected);
  });

  it("PSW-51 접속 안내에 모델 프로필 상태 쓰기 실패 경고가 한 줄 (T-1582)", async () => {
    const bad = harness({
      up: true,
      query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], profileStoreWriteErrors: 3 } },
    });
    await runChatFlow(bad.deps);
    const expected = formatStoreWriteErrorWarnings(KO.gateway, { profileStoreWriteErrors: 3 }, LOG)[0]!;
    expect(bad.shown().split(expected)).toHaveLength(2);
    expect(bad.err.join("")).not.toContain(expected);
  });

  it("T-96·T-142 CLI가 끝난 뒤 응답을 해석할 수 없으면 버전 불일치 문구다", () => {
    const line = formatChatExitLine(KO.gateway, { kind: "incompatible" });
    expect(line).toContain("버전이 달라");
    expect(line).toContain("상주 사유를 알 수 없습니다");
    expect(line).toContain("sponge gateway restart");
    expect(line).not.toContain("이전 버전");
  });
});

describe("sponge chat — 상태판 notices (T-1824)", () => {
  const NOTICES = [
    { id: "gatewayLog", text: "  ⚠ 로그 줄 (상태판)" },
    { id: "missedInbox", text: "  ⚠ 보관함 줄 (상태판)" },
  ];
  const query = (notices?: { id: string; text: string }[]): GatewayStatusQuery => ({
    kind: "ok",
    status: {
      uptime: 5,
      activeSessions: 0,
      pid: 99,
      keepAlive: [],
      logWriteErrors: 2,
      sessionStoreWriteErrors: 1,
      channels: { telegram: { polling: "failed", restarts: 3 } },
      ...(notices !== undefined ? { notices } : {}),
    },
  });

  it("SN-L4 notices 가 오면 접속 안내에 그 줄이 한 번씩 — 로그 쓰기 실패도 이제 나오고, 옛 칸의 줄은 내지 않는다", async () => {
    const h = harness({ up: true, query: query(NOTICES) });
    await runChatFlow(h.deps);
    expect(h.err.join("")).not.toContain("상태판");
    const err = h.shown();
    expect(err.split("로그 줄 (상태판)")).toHaveLength(2);
    expect(err.split("보관함 줄 (상태판)")).toHaveLength(2);
    expect(err).not.toContain(formatStoreWriteErrorWarnings(KO.gateway, { sessionStoreWriteErrors: 1 }, LOG)[0]!);
    // The channel line is not a status-board notice: it still comes, before the board's lines.
    const polling = formatChannelPollingWarnings(KO.gateway, { telegram: { polling: "failed", restarts: 3 } }, LOG)[0]!;
    expect(err.indexOf(polling)).toBeGreaterThanOrEqual(0);
    expect(err.indexOf(polling)).toBeLessThan(err.indexOf("로그 줄 (상태판)"));
  });

  it("SN-L4b notices 가 없으면(옛 Gateway) 옛 칸을 지금처럼 읽는다", async () => {
    const h = harness({ up: true, query: query() });
    await runChatFlow(h.deps);
    expect(h.err.join("")).not.toContain(formatStoreWriteErrorWarnings(KO.gateway, { sessionStoreWriteErrors: 1 }, LOG)[0]!);
    const err = h.shown();
    expect(err).toContain(formatStoreWriteErrorWarnings(KO.gateway, { sessionStoreWriteErrors: 1 }, LOG)[0]!);
    expect(err).not.toContain("상태판");
  });
});

describe("T-1846 sponge chat — 접속 줄을 CLI 화면에 넘긴다", () => {
  /** `runCli` 가 받은 목록을 잡는다. 나머지 하네스 동작(stderr 기록 등)은 그대로. */
  function capturing(options: Options) {
    const h = harness(options);
    let handed: readonly ChatConnectNotice[] | undefined;
    const inner = h.deps.runCli;
    const deps: ChatFlowDeps = {
      ...h.deps,
      runCli: async (notices) => {
        handed = notices;
        return inner(notices);
      },
    };
    return { ...h, deps, handed: () => handed };
  }
  const stderrLines = (err: string[]): string[] => err.join("").split("\n").filter((line) => line.trim() !== "");

  it("T-1846 CN-8 T-1849 넘긴 목록은 접속 줄·폴링 경고·health 줄의 문자열·순서, 등급은 시작 줄 info·나머지 warning — stderr 에는 그 어느 줄도 없다", async () => {
    const channels = { telegram: { polling: "restarting" as const, restarts: 2 } };
    const h = capturing({
      up: true,
      query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], channels, projectRegistryUnreadable: true } },
    });
    await runChatFlow(h.deps);
    const handed = h.handed()!;
    const polling = formatChannelPollingWarnings(KO.gateway, channels, LOG)[0]!;
    const registry = KO.gateway.status.projectRegistryUnreadable("/home/u/.sponge/state/projects.json");
    expect(handed.map((n) => n.severity)).toEqual(["info", "warning", "warning"]);
    expect(handed[0]!.text).toContain("Gateway 연결됨");
    expect(handed[1]!.text).toBe(polling);
    expect(handed[2]!.text).toBe(registry);
    // T-1849: 줄은 CLI 화면 한 곳에만 — stderr 에는 어느 줄도 없다.
    for (const line of stderrLines(h.err)) expect(handed.map((n) => n.text)).not.toContain(line);
    for (const notice of handed) expect(h.err.join("")).not.toContain(notice.text);
  });

  it("T-1846 CN-9 경고가 없으면 시작 줄 하나만 넘긴다", async () => {
    const h = capturing({ up: true });
    await runChatFlow(h.deps);
    expect(h.handed()).toHaveLength(1);
    expect(h.handed()![0]).toEqual({ text: expect.stringContaining("Gateway 연결됨"), severity: "info" });
  });

  it("T-1846 CN-10 첫 프로젝트 흐름의 줄(earlierNotices)은 목록 맨 앞에 그대로, 그 뒤에 이 흐름의 줄", async () => {
    const skipped = { text: "⚠ 프로젝트 목록을 읽을 수 없어 첫 프로젝트 질문을 건너뜁니다", severity: "warning" as const };
    const channels = { telegram: { polling: "failed" as const, restarts: 5 } };
    const h = capturing({ up: true, query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], channels } } });
    await runChatFlow({ ...h.deps, earlierNotices: [skipped] });
    const handed = h.handed()!;
    expect(handed[0]).toEqual(skipped);
    expect(handed.map((n) => n.severity)).toEqual(["warning", "info", "warning"]);
  });

  it("T-1849 CN-29 CLI 를 띄우기 전에 끝나는 흐름은 runCli 를 부르지 않고, 실패 안내는 stderr 에 그대로", async () => {
    const h = harness({ unresponsivePid: 51 });
    expect(await runChatFlow(h.deps)).toBe(1);
    expect(h.events).not.toContain("cli");
    expect(h.handed).toEqual([]);
    expect(h.err.join("")).toContain("sponge gateway restart");
  });

  it("T-1849 CN-30 이 흐름이 만든 줄에는 printed 칸이 없고, 앞 흐름의 printed 줄은 그대로 맨 앞에", async () => {
    const skipped = { text: "⚠ 첫 프로젝트 줄", severity: "warning" as const, printed: true };
    const channels = { telegram: { polling: "failed" as const, restarts: 5 } };
    const h = capturing({ up: true, query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], channels } } });
    await runChatFlow({ ...h.deps, earlierNotices: [skipped] });
    const handed = h.handed()!;
    expect(handed[0]).toEqual(skipped);
    for (const notice of handed.slice(1)) expect("printed" in notice).toBe(false);
  });

  it("T-1846 CN-11 기동 진행 문구(시작 중)는 넘기지 않는다", async () => {
    const h = capturing({});
    await runChatFlow(h.deps);
    const handed = h.handed()!;
    expect(h.err.join("")).toContain(KO.chat.starting.trim());
    expect(handed.some((n) => n.text.includes(KO.chat.starting.trim()))).toBe(false);
    expect(handed).toHaveLength(1);
    expect(handed[0]!.severity).toBe("info");
  });
});

