/**
 * 영어 설정의 `sponge` 명령 — 문구만 바뀌고 줄 구성·종료 코드·부작용은 그대로인가.
 *
 * 한국어 출력은 기존 테스트(`gateway-command.test.ts` 의 골든 스냅샷 등)가 글자 그대로 지킨다. 여기는 문구 파일
 * 두 벌의 모양과, 같은 상황을 두 언어로 돌렸을 때 달라지면 안 되는 것을 본다.
 */
import { describe, expect, it } from "vitest";
import { GatewayRpcTimeoutError } from "../../../src/adapters/channels/cli/gateway-rpc.js";
import type { KeepAliveReason } from "../../../src/contracts/gateway/payloads.js";
import type { Locale } from "../../../src/contracts/config/locale.js";
import { runChatFlow } from "../../../src/entrypoints/sponge/commands/chat.js";
import {
  formatChatExitLine,
  formatChatStartLine,
  formatKeepAliveReasons,
  handleGatewayCommand,
  queryGatewayStatus,
  runModeLabel,
  type GatewayCommandDeps,
  type GatewayCommandManager,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { runProjectNew } from "../../../src/entrypoints/sponge/commands/project.js";
import { runSetupCommand } from "../../../src/entrypoints/sponge/commands/setup.js";
import { createSetupGatewayPort } from "../../../src/entrypoints/sponge/commands/setup-gateway.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { HANGUL } from "../../helpers/copy-leaves.js";
import { harness, okQuery, type World } from "./gateway-world.js";
import { IDLE_CLAIM_PAUSE } from "../../helpers/setup-gateway-port.js";

const KO = spongeText("ko");
const EN = spongeText("en");

describe("sponge 명령 문구 — ko·en 두 벌", () => {
  it("T4 값이 들어가는 문구는 두 언어 모두 그 값을 담는다", () => {
    for (const text of [KO, EN]) {
      const g = text.gateway;
      expect(text.entry.unknownCommand("daemon")).toContain("daemon");
      expect(text.entry.projectCreated("acme")).toContain("'acme'");
      expect(text.project.created("acme", text.project.viaGateway)).toContain("/project use acme");
      expect(text.project.badName("Bad!")).toContain("Bad!");
      expect(text.project.rpcTimeout("project.new")).toContain("project.new");
      expect(text.setup.noResponse(15)).toContain("15");
      expect(text.setup.stuck(41)).toContain("pid 41");
      expect(g.status.running(41, "M")).toContain("pid 41");
      expect(g.status.foreignOnPort("3000", 77)).toContain("3000");
      expect(g.status.foreignOnPort("3000", 77)).toContain("pid 77");
      expect(g.failure.portTaken("3000")).toContain("lsof -i :3000");
      expect(g.failure.foreignHint(77)).toContain("kill 77");
      expect(g.failure.unresponsive(41, "/log")).toContain("/log");
      expect(g.stop.stuck(41)).toContain("kill -9 41");
      expect(g.install.stuck(41)).toContain("kill 41");
      expect(g.install.registered("/def")).toContain("/def");
      expect(g.chatExit.staying(41, "R")).toContain("sponge gateway stop");
    }
  });

  it("H2 status 머리 줄은 접두를 포함해 글자가 그대로다", () => {
    expect(KO.gateway.status.running(41, "M")).toBe("[sponge] Gateway: 실행 중 (pid 41) · M");
    expect(KO.gateway.status.notRunning("M")).toBe("[sponge] Gateway: 실행 중 아님 · M");
    expect(EN.gateway.status.running(41, "M")).toBe("[sponge] Gateway: running (pid 41) · M");
    expect(EN.gateway.status.notRunning("M")).toBe("[sponge] Gateway: not running · M");
  });

  it("머리표·머리줄·명령 예시는 두 언어가 같다", () => {
    const shape = (s: string) => s.split("\n").map((line) => line.match(/^(\s*(?:\[sponge\]|Usage:|Commands:|Environment:|Config:|⚠|·|\[\d\])?)/)?.[1]);
    expect(shape(EN.help("/c/sponge.config.json"))).toEqual(shape(KO.help("/c/sponge.config.json")));
    expect(shape(EN.gateway.usage)).toEqual(shape(KO.gateway.usage));
    expect(shape(EN.entry.firstProject)).toEqual(shape(KO.entry.firstProject));
    // 도움말의 명령·환경변수 이름 열은 글자까지 같다.
    const names = (s: string) => s.split("\n").map((line) => line.match(/^ {2}(\S+(?: \S+)*?) {2,}/)?.[1] ?? "");
    expect(names(EN.help("/c/sponge.config.json")).filter(Boolean)).toEqual(names(KO.help("/c/sponge.config.json")).filter(Boolean));
    expect(names(EN.gateway.usage).filter(Boolean)).toEqual(["status", "start", "stop", "restart", "install", "uninstall"]);
    for (const text of [KO, EN]) {
      expect(text.gateway.incompatible.busy("x")).toContain("`sponge gateway restart`");
      expect(text.gateway.incompatible.unknownActivity).toContain("`sponge gateway restart`");
      expect(text.gateway.install.linuxLinger).toContain("`loginctl enable-linger $USER`");
      expect(text.gateway.install.apiKeys("/x/config/sponge.config.json")).toContain("/x/config/sponge.config.json");
      expect(text.gateway.install.apiKeys("/x/config/sponge.config.json")).not.toContain("~/.sponge");
      expect(text.gateway.stop.serviceNote).toHaveLength(2);
      // C20 — 등록 뒤 응답 없음 보고와 보호 폴더 안내는 두 언어 모두에 있고 넘긴 값을 싣는다.
      expect(text.gateway.install.notResponding(15, "/l/daemon.log")).toContain("/l/daemon.log");
      expect(text.gateway.install.notResponding(15, "/l/daemon.log")).toContain("sponge gateway uninstall");
      expect(text.gateway.protectedFolderHint("/Users/u/Documents")).toContain("/Users/u/Documents");
    }
  });
});

// ── 같은 상황을 두 언어로 ──────────────────────────────────────────────

const failManager = (key: keyof GatewayCommandManager): Partial<GatewayCommandManager> => ({
  [key]: async () => ({ ok: false, error: "boom" }),
});

const ALL_REASONS: KeepAliveReason[] = [
  { kind: "service" },
  { kind: "telegram" },
  { kind: "cron", jobs: 2 },
  { kind: "run", runs: 1 },
  { kind: "maintenance", jobs: 1 },
];

const SCENARIOS: Array<[string, string, Partial<World>, Partial<GatewayCommandDeps>, Partial<GatewayCommandManager>]> = [
  ["서브커맨드 없음", "", {}, {}, {}],
  ["알 수 없는 서브커맨드", "bogus", {}, {}, {}],
  ["status 꺼짐", "status", {}, {}, {}],
  ["status 꺼짐 · 남의 Gateway", "status", { responderPid: 77 }, {}, {}],
  ["status 꺼짐 · 포트 점유", "status", { portTaken: true }, {}, {}],
  ["status 실행 중 · 사유 전부", "status", { pid: 41, query: okQuery(ALL_REASONS, 41) }, {}, {}],
  ["status 실행 중 · 사유 없음", "status", { pid: 41, query: okQuery([], 41) }, {}, {}],
  ["status 실행 중 · 버전 불일치", "status", { pid: 41, query: { kind: "incompatible" } }, {}, {}],
  ["status 실행 중 · 버전 불일치 · 유휴", "status", { pid: 41, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } } }, {}, {}],
  ["status 실행 중 · 버전 불일치 · 바쁨", "status", { pid: 41, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 1, clients: 2 } } }, {}, {}],
  ["status 꺼짐 · 버전이 다른 남의 Gateway", "status", { responderPid: 77, query: { kind: "incompatible", gatewayProtocol: 2 } }, {}, {}],
  ["status 실행 중 · 무응답", "status", { pid: 41, silent: true }, {}, {}],
  ["status 실행 중 · 남의 Gateway 가 답함", "status", { pid: 41, responderPid: 77 }, {}, {}],
  ["status 상시 · 서비스 표지 없음", "status", { pid: 41, installed: true, query: okQuery([{ kind: "cron", jobs: 1 }], 41) }, {}, {}],
  ["install macOS 성공", "install", {}, {}, {}],
  ["install Linux 성공", "install", {}, { platform: "linux" }, {}],
  ["install 실행 중인 세션 Gateway를 먼저 내린다", "install", { pid: 41 }, {}, {}],
  ["install 종료 못 함", "install", { pid: 41, diesOnStop: false }, {}, {}],
  ["install 미지원 플랫폼", "install", {}, { platform: "win32" }, {}],
  ["install 매니저 실패", "install", {}, {}, failManager("install")],
  ["uninstall 성공", "uninstall", { installed: true }, {}, {}],
  ["uninstall 등록 없음", "uninstall", {}, {}, { uninstall: async () => ({ ok: true, value: { status: "not-installed" } }) }],
  ["uninstall 실패", "uninstall", { installed: true }, {}, failManager("uninstall")],
  ["start 꺼짐 → 기동 성공", "start", {}, {}, {}],
  ["start 이미 실행 중", "start", { pid: 41 }, {}, {}],
  ["start 버전 불일치 · 모름", "start", { pid: 41, query: { kind: "incompatible" } }, {}, {}],
  ["start 버전 불일치 · 유휴 → 재시작", "start", { pid: 41, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } }, queryAfterLaunch: okQuery([]) }, {}, {}],
  ["start 버전 불일치 · 재시작해도 그대로", "start", { pid: 41, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } } }, {}, {}],
  ["start 버전 불일치 · 종료 안 됨", "start", { pid: 41, diesOnStop: false, query: { kind: "incompatible", gatewayProtocol: 2, activity: { activeRuns: 0, clients: 0 } } }, {}, {}],
  ["start 기동 뒤 무응답", "start", { comesUp: false }, {}, {}],
  ["start 띄운 것이 바로 죽음", "start", { comesUp: false, childExitsAfterMs: 100, bootLogTail: ["Error: boom"] }, {}, {}],
  ["start 남의 Gateway", "start", { responderPid: 77 }, {}, {}],
  ["start 포트 점유", "start", { portTaken: true }, {}, {}],
  ["start 실행 파일 없음", "start", { spawnThrows: true }, {}, {}],
  ["start 상시 서비스 시작", "start", { installed: true }, {}, {}],
  ["start 서비스 시작 실패", "start", { installed: true }, {}, failManager("start")],
  ["stop 실행 중", "stop", { pid: 41 }, {}, {}],
  ["stop 상시 모드", "stop", { pid: 41, installed: true }, {}, {}],
  ["stop 꺼져 있음", "stop", {}, {}, {}],
  ["stop 종료 못 함", "stop", { pid: 41, diesOnStop: false }, {}, {}],
  ["stop 남의 Gateway 가 남음", "stop", { responderPid: 77 }, {}, {}],
  ["restart 실행 중 → 성공", "restart", { pid: 41 }, {}, {}],
  ["restart 꺼져 있음", "restart", {}, {}, {}],
  ["restart 종료 못 함", "restart", { pid: 41, diesOnStop: false }, {}, {}],
  ["restart 상시 재시작", "restart", { pid: 41, installed: true }, {}, {}],
  ["restart 응답 없음", "restart", { pid: 41, comesUp: false }, {}, {}],
];

async function runGateway(locale: Locale, sub: string, world: Partial<World>, overrides: Partial<GatewayCommandDeps>, manager: Partial<GatewayCommandManager>) {
  const h = harness(world, { ...overrides, text: spongeText(locale) }, manager);
  const code = await handleGatewayCommand(sub === "" ? [] : [sub], h.deps);
  return { code, stdout: h.out.join(""), stderr: h.err.join(""), calls: h.calls };
}

/** 줄의 뼈대 — 들여쓰기·머리표·기호와, 줄에 든 숫자·경로·백틱 명령(언어와 무관한 것). */
function skeleton(output: string): string[] {
  return output.split("\n").map((line) => {
    const lead = line.match(/^(\s*(?:\[sponge\]|Usage:|│|⚠|·)?)/)?.[1] ?? "";
    const facts = [...line.matchAll(/pid \d+|kill(?: -9)? \d+|`[^`]+`|\/[\w./-]+|lsof -i :\d+|PORT=|boom/g)].map((m) => m[0]).sort();
    return `${lead}|${facts.join(",")}`;
  });
}

describe("sponge gateway — 두 언어", () => {
  it.each(SCENARIOS)("T10·T11·T12 %s", async (_name, sub, world, overrides, manager) => {
    const ko = await runGateway("ko", sub, world, overrides, manager);
    const en = await runGateway("en", sub, world, overrides, manager);

    // T12 종료 코드와 부작용은 언어와 무관하다.
    expect(en.code).toBe(ko.code);
    expect(en.calls).toEqual(ko.calls);
    // T10 영어 출력에 한글이 없고, 한국어 출력은 실제로 한국어다.
    expect(HANGUL.test(en.stdout + en.stderr)).toBe(false);
    expect(HANGUL.test(ko.stdout + ko.stderr)).toBe(true);
    expect(en.stdout + en.stderr).not.toBe("");
    // T11 줄 수, 줄마다의 머리표·기호, 줄에 든 pid·경로·명령이 같다. 어느 스트림으로 나가는지도 같다.
    expect(skeleton(en.stdout)).toEqual(skeleton(ko.stdout));
    expect(skeleton(en.stderr)).toEqual(skeleton(ko.stderr));
  });

  it("시나리오가 실패·성공·차단을 고루 담는다", async () => {
    const codes = await Promise.all(SCENARIOS.map(([, sub, world, overrides, manager]) => runGateway("en", sub, world, overrides, manager)));
    expect(codes.filter((r) => r.code === 0).length).toBeGreaterThan(15);
    expect(codes.filter((r) => r.code === 1).length).toBeGreaterThan(12);
  });

  it("T10 영어 status 는 실행 방식·사유·로그를 영어로 말한다", async () => {
    const { stdout } = await runGateway("en", "status", { pid: 41, query: okQuery(ALL_REASONS, 41) }, {}, {});
    expect(stdout).toContain("[sponge] Gateway: running (pid 41) · session mode\n");
    expect(stdout).toContain(
      "  Stays up because: always-on mode (OS service) · Telegram channel · 2 scheduled jobs · 1 run in progress · 1 system job in progress\n",
    );
    expect(stdout).toContain("  To stop it: sponge gateway stop\n");
  });

  it("문구 조각 — 실행 방식과 상주 사유", () => {
    expect(runModeLabel(KO.gateway, "service")).toBe("상시 모드");
    expect(runModeLabel(KO.gateway, "session")).toBe("세션 모드");
    expect(runModeLabel(EN.gateway, "service")).toBe("always-on mode");
    expect(formatKeepAliveReasons(KO.gateway, ALL_REASONS)).toBe(
      "상시 모드 (OS 서비스) · Telegram 채널 · 예약 2건 · 실행 중인 작업 1건 · 시스템 작업 진행 중 1건",
    );
    expect(formatKeepAliveReasons(EN.gateway, [{ kind: "cron", jobs: 1 }, { kind: "run", runs: 3 }])).toBe(
      "1 scheduled job · 3 runs in progress",
    );
  });

  it("T7 상태 조회는 시간 초과도 다른 실패도 던지지 않고 '닿지 않음'으로 읽는다", async () => {
    for (const error of [new GatewayRpcTimeoutError("status"), new Error("ECONNREFUSED")]) {
      const result = await queryGatewayStatus("ws://localhost:3999", async () => {
        throw error;
      });
      expect(result).toEqual({ kind: "unreachable" });
    }
  });
});

describe("sponge chat 의 앞뒤 줄 — 두 언어", () => {
  it("시작·종료 줄은 줄 수가 같고 영어 쪽에 한글이 없다", () => {
    const queries: GatewayStatusQuery[] = [{ kind: "incompatible" }, { kind: "unreachable" }, okQuery([]), okQuery(ALL_REASONS)];
    for (const query of queries) {
      const ko = formatChatExitLine(KO.gateway, query);
      const en = formatChatExitLine(EN.gateway, query);
      expect(HANGUL.test(en)).toBe(false);
      expect(skeleton(en)).toEqual(skeleton(ko));
      expect(en.match(/\n/g)).toHaveLength(1);
    }
    for (const event of ["connected", "service-started", "session-started"] as const) {
      for (const mode of ["service", "session"] as const) {
        const en = formatChatStartLine(EN.gateway, event, mode);
        expect(HANGUL.test(en)).toBe(false);
        expect(en).toMatch(/^\[sponge\] .+ \((always-on|session) mode\)\n$/);
      }
    }
    expect(formatChatExitLine(EN.gateway, okQuery([{ kind: "cron", jobs: 1 }], 99))).toBe(
      "[sponge] The Gateway stays in the background (pid 99) — because: 1 scheduled job · to stop it: sponge gateway stop\n",
    );
  });

  async function chat(locale: Locale, world: Partial<World>) {
    const h = harness(world, { text: spongeText(locale) });
    const err: string[] = [];
    const code = await runChatFlow({ gateway: h.deps, runCli: async () => 7, stderr: (t) => err.push(t) });
    return { code, err: err.join(""), calls: h.calls };
  }

  it.each<[string, Partial<World>]>([
    ["꺼져 있어 띄운다", {}],
    ["이미 떠 있다", { pid: 41 }],
    ["상시 서비스를 시작한다", { installed: true }],
    ["남의 Gateway 라 붙지 않는다", { responderPid: 77 }],
    ["띄웠지만 답이 없다", { comesUp: false }],
    ["설정 파일이 파손됐다", { pid: 41, corruptConfigNotice: "broken-config-notice" }],
  ])("T18 %s — 종료 코드·줄 구성이 같고 영어에 한글이 없다", async (_name, world) => {
    const ko = await chat("ko", world);
    const en = await chat("en", world);
    expect(en.code).toBe(ko.code);
    expect(en.calls).toEqual(ko.calls);
    expect(HANGUL.test(en.err)).toBe(false);
    expect(skeleton(en.err)).toEqual(skeleton(ko.err));
  });
});

describe("sponge project new — 두 언어", () => {
  function setup(locale: Locale, world: Partial<World>, failure?: Error) {
    const gateway = harness(world, { text: spongeText(locale) });
    const out: string[] = [];
    const err: string[] = [];
    const run = (args: string[]) =>
      runProjectNew(args, {
        gateway: gateway.deps,
        submitViaGateway: async (params) => {
          if (failure) throw failure;
          return params.name;
        },
        stdout: (text) => void out.push(text),
        stderr: (text) => void err.push(text),
      });
    return { run, out: () => out.join(""), err: () => err.join("") };
  }

  it("T13 한국어 시간 초과 문구는 옮기기 전 그대로다", async () => {
    const h = setup("ko", { pid: 41 }, new GatewayRpcTimeoutError("project.new"));
    expect(await h.run(["new", "alpha"])).toBe(1);
    expect(h.err()).toBe("[sponge] gateway RPC 타임아웃: project.new\n");
  });

  it("T14 영어 시간 초과 문구에 한글이 없고, 다른 오류는 자기 메시지 그대로 나간다", async () => {
    const timeout = setup("en", { pid: 41 }, new GatewayRpcTimeoutError("project.new"));
    expect(await timeout.run(["new", "alpha"])).toBe(1);
    expect(timeout.err()).toBe("[sponge] gateway RPC timed out: project.new\n");

    for (const locale of ["ko", "en"] as const) {
      const other = setup(locale, { pid: 41 }, new Error("project already exists: alpha"));
      expect(await other.run(["new", "alpha"])).toBe(1);
      expect(other.err()).toBe("[sponge] project already exists: alpha\n");
    }
  });

  it("T-591 사용법 줄은 설정 언어를 따른다 — 한국어는 한글 인자 이름, 영어는 한글 없음", async () => {
    const ko = setup("ko", {});
    expect(await ko.run([])).toBe(1);
    expect(ko.err()).toBe("Usage: sponge project new <이름> [설명]\n");
    const en = setup("en", {});
    expect(await en.run(["bogus"])).toBe(1);
    expect(en.err()).toBe("Usage: sponge project new <name> [description]\n");
  });

  it("T18 성공·잘못된 이름·사용법 — 영어에 한글이 없고 종료 코드가 같다", async () => {
    const cases: Array<[string[], Partial<World>]> = [
      [["new", "alpha"], { pid: 41 }],
      [["new", "alpha"], {}],
      [["new", "Bad!"], {}],
      [["list"], {}],
      [["new", "alpha"], { responderPid: 77 }],
    ];
    for (const [args, world] of cases) {
      const ko = setup("ko", world);
      const en = setup("en", world);
      expect(await en.run(args)).toBe(await ko.run(args));
      expect(HANGUL.test(en.out() + en.err())).toBe(false);
      expect(skeleton(en.out() + en.err())).toEqual(skeleton(ko.out() + ko.err()));
    }
  });

  it("T-1524 L1 생성 완료 줄은 Gateway 가 꺼져 있던 때도 Gateway 경유 글자다 (ko·en)", async () => {
    for (const locale of ["ko", "en"] as const) {
      const off = setup(locale, {});
      const on = setup(locale, { pid: 41 });
      expect(await off.run(["new", "alpha"])).toBe(0);
      expect(await on.run(["new", "alpha"])).toBe(0);
      expect(off.out()).toBe(on.out());
      expect(off.out()).toBe(spongeText(locale).project.created("alpha", spongeText(locale).project.viaGateway));
    }
    const en = setup("en", {});
    await en.run(["new", "alpha"]);
    expect(en.out()).toBe("[sponge] Created project 'alpha' (gateway RPC). Enter it in `sponge chat` with /project use alpha to fill in its settings together.\n");
    expect(HANGUL.test(en.out() + en.err())).toBe(false);
  });
});

describe("sponge setup — 두 언어", () => {
  const port = {
    probe: async () => ({ installed: false, gatewayRunning: false, service: { available: true as const } }),
    apply: async () => ({ mode: "session" as const, gateway: { state: "off" as const }, gatewayLogPath: "/l" }),
    ...IDLE_CLAIM_PAUSE,
  };
  const run = async (locale: Locale, error: Error) => {
    const err: string[] = [];
    const code = await runSetupCommand({
      gateway: port,
      text: spongeText(locale).setup,
      gatewayText: spongeText(locale).gateway,
      blockedByConfig: async () => undefined,
      blockedBySecrets: () => undefined,
      runWizard: async () => {
        throw error;
      },
      stderr: (t) => err.push(t),
    });
    return { code, err: err.join("") };
  };

  it("T18 취소와 오류 안내", async () => {
    expect(await run("ko", new Error("setup aborted"))).toEqual({ code: 1, err: "[sponge] 설정이 취소되었습니다.\n" });
    expect(await run("en", new Error("setup aborted"))).toEqual({ code: 1, err: "[sponge] Setup was cancelled.\n" });
    expect(await run("ko", new Error("boom"))).toEqual({ code: 1, err: "[sponge] 설정 오류: boom\n" });
    expect(await run("en", new Error("boom"))).toEqual({ code: 1, err: "[sponge] Setup error: boom\n" });
  });

  it("T18 실행 방식 적용 실패의 사유는 그 언어로 위자드에 넘어간다", async () => {
    const apply = async (locale: Locale, world: Partial<World>, overrides: Partial<GatewayCommandDeps>, mode: "session" | "service") => {
      const h = harness(world, { ...overrides, text: spongeText(locale) });
      return createSetupGatewayPort(h.deps).apply({ mode, restart: "restart" });
    };
    const cases: Array<[Partial<World>, Partial<GatewayCommandDeps>, "session" | "service"]> = [
      [{ pid: 41, diesOnStop: false }, {}, "service"],
      [{ comesUp: false }, {}, "service"],
      [{}, { platform: "win32" }, "service"],
    ];
    for (const [world, overrides, mode] of cases) {
      const ko = await apply("ko", world, overrides, mode);
      const en = await apply("en", world, overrides, mode);
      expect(en.failure?.kind).toBe(ko.failure?.kind);
      expect(en.failure).toBeDefined();
      expect(HANGUL.test(en.failure?.detail ?? "")).toBe(false);
      expect(HANGUL.test(ko.failure?.detail ?? "")).toBe(true);
      expect(en.gateway).toEqual(ko.gateway);
    }
    expect((await apply("ko", { pid: 41, diesOnStop: false }, {}, "service")).failure?.detail).toBe(
      "실행 중인 Gateway(pid 41)가 종료되지 않았습니다",
    );
    expect((await apply("ko", { comesUp: false }, {}, "service")).failure?.detail).toBe("Gateway가 15초 안에 응답하지 않았습니다");
  });
});
