import { describe, it, expect } from "vitest";
import path from "node:path";
import stringWidth from "string-width";
import {
  buildDaemonSpec,
  handleGatewayCommand,
  ensureGatewayRunning,
  formatStoreWriteErrorWarnings,
  installService,
  queryGatewayStatus,
  restartGateway,
  uninstallService,
  GATEWAY_STOP_TIMEOUT_MS,
  STATUS_RPC_TIMEOUT_MS,
  type GatewayCommandDeps,
  type GatewayCommandManager,
  type GatewayStatusQuery,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { renderLaunchdPlist, renderSystemdUnit } from "../../../src/core/daemon/service-definition.js";
import { GATEWAY_UP_TIMEOUT_MS } from "../../../src/core/gateway/ensure-policy.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../../src/contracts/gateway/frames.js";
import { CATALOGS } from "../../../src/contracts/copy/catalogs.js";
import type { GatewayStatusPayload } from "../../../src/contracts/gateway/payloads.js";
import { gatewayText } from "../../../src/entrypoints/gateway/gateway-text.js";
import { SMALL_SCREENS, ansiRows, smallCharacter } from "../../../src/adapters/channels/cli/character-art.js";
import { GatewayPidFileUnreadableError } from "../../../src/platform/gateway/pid-file.js";

/** A protocol number this build does not speak. */
const OTHER_PROTOCOL = DEFAULT_PROTOCOL_VERSION + 1;

import { BOOT_LOG, DEFINITION, LOG, harness, okQuery, sideEffects, type World } from "./gateway-world.js";


describe("gateway — 인자 파싱", () => {
  it("U-58 서브커맨드 없이 호출하면 usage와 종료 코드 1이고 부수효과가 없다", async () => {
    const h = harness();
    expect(await handleGatewayCommand([], h.deps)).toBe(1);
    expect(h.err.join("")).toContain("Usage: sponge gateway");
    expect(h.calls).toEqual([]);
  });

  it("U-57 알 수 없는 서브커맨드는 이름을 알리고 여섯 서브커맨드를 나열하며 부수효과가 없다", async () => {
    for (const sub of ["foo", "reload"]) {
      const h = harness({ pid: 77 });
      expect(await handleGatewayCommand([sub], h.deps)).toBe(1);
      const text = h.err.join("");
      expect(text).toContain(sub);
      for (const known of ["status", "start", "stop", "restart", "install", "uninstall"]) {
        expect(text).toMatch(new RegExp(`^  ${known}\\b`, "m"));
      }
      expect(h.calls).toEqual([]);
      expect(h.world.pid).toBe(77);
    }
  });
});

describe("gateway status (D5)", () => {
  it("U-35 세션 모드·실행 중이면 pid·사유·로그 경로를 보여주고 서비스 정의는 없다", async () => {
    const h = harness({ pid: 99, query: okQuery([{ kind: "telegram" }, { kind: "cron", jobs: 2 }]) });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    const text = h.out.join("");
    expect(text).toContain("세션 모드");
    expect(text).toContain("pid 99");
    expect(text).toContain("Telegram 채널");
    expect(text).toContain("예약 2건");
    expect(text).toContain(LOG);
    expect(text).toContain("sponge gateway stop");
    expect(text).not.toContain("서비스 정의");
    expect(text).not.toContain("daemon.log");
  });

  it("U-36 상시 모드면 서비스 정의 경로와 부트 로그가 추가된다", async () => {
    const h = harness({ installed: true, pid: 99, query: okQuery([{ kind: "service" }, { kind: "maintenance", jobs: 3 }]) });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    const text = h.out.join("");
    expect(text).toContain("상시 모드");
    expect(text).toContain("시스템 작업 진행 중 3건");
    expect(text).not.toContain("이전 형식");
    expect(text).toContain(DEFINITION);
    expect(text).toContain(path.join("/home/u", ".sponge", "logs", "daemon.log"));
    expect(text).toContain(LOG);
  });

  it("U-38 프로세스는 있는데 RPC가 응답하지 않으면 pid는 보이고 사유는 조회 실패다", async () => {
    const h = harness({ pid: 99, query: { kind: "unreachable" } });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    expect(h.out.join("")).toContain("pid 99");
    expect(h.out.join("")).toContain("조회 실패");
  });

  it("U-39 사유가 없는 실행 중이면 '없음'을 명시한다", async () => {
    const h = harness({ pid: 99, query: okQuery([]) });
    await handleGatewayCommand(["status"], h.deps);
    expect(h.out.join("")).toMatch(/상주 사유: 없음/);
  });

  it("D8 버전이 다른 Gateway면 종료로 읽지 않고 restart를 안내한다", async () => {
    const h = harness({ pid: 99, query: { kind: "incompatible" } });
    await handleGatewayCommand(["status"], h.deps);
    expect(h.out.join("")).toContain("실행 중 (pid 99)");
    expect(h.out.join("")).toContain("sponge gateway restart");
  });

  it("U-40 미지원 플랫폼·서비스 조회 실패는 예외 없이 세션 모드로 보인다", async () => {
    const unsupported = harness(
      { pid: undefined },
      { platform: "win32" },
      { status: async () => ({ ok: true, value: { status: "unsupported", platform: "win32" } }) },
    );
    expect(await handleGatewayCommand(["status"], unsupported.deps)).toBe(0);
    expect(unsupported.out.join("")).toContain("세션 모드");

    const failing = harness({ pid: undefined }, {}, { status: async () => ({ ok: false, error: "launchctl 실행 실패" }) });
    expect(await handleGatewayCommand(["status"], failing.deps)).toBe(0);
    expect(failing.out.join("")).toContain("세션 모드");
  });
});

describe("gateway start (D5·D6)", () => {
  it("U-42·U-47 세션 모드·꺼져 있으면 detached로 띄우고 포트를 기다린다", async () => {
    const h = harness();
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(0);
    expect(h.calls).toEqual(["spawn"]);
    expect(h.out.join("")).toContain("세션 모드");
    expect(h.out.join("")).toContain("pid 200");
  });

  it("U-44 이미 실행 중이면 두 모드 모두 아무것도 띄우지 않고 pid를 알린다", async () => {
    for (const installed of [false, true]) {
      const h = harness({ installed, pid: 99 });
      expect(await handleGatewayCommand(["start"], h.deps)).toBe(0);
      expect(h.calls).toEqual([]);
      expect(h.out.join("")).toContain("pid 99");
    }
  });

  it("U-45 상시 모드에서 서비스 시작이 실패하면 사유를 알리고 포트를 기다리지 않는다", async () => {
    const failures: Array<[GatewayCommandManager["start"], string]> = [
      [async () => ({ ok: false, error: "launchctl kickstart 실패: boom" }), "boom"],
      [async () => ({ ok: true, value: { status: "not-installed" } }), "등록된 서비스가 없습니다"],
      [async () => ({ ok: true, value: { status: "unsupported", platform: "win32" } }), "지원하지 않는 플랫폼"],
    ];
    for (const [start, expected] of failures) {
      const h = harness({ installed: true }, {}, { start });
      expect(await handleGatewayCommand(["start"], h.deps)).toBe(1);
      expect(h.err.join("")).toContain(expected);
      expect(h.calls).toEqual([]);
    }
  });

  it("U-46 포트 대기가 시간 초과면 실패하고 로그 경로를 알린다", async () => {
    const h = harness({ comesUp: false });
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(1);
    expect(h.err.join("")).toContain(LOG);
  });
});

describe("gateway stop (D5)", () => {
  it("U-48 세션 모드·실행 중이면 SIGTERM 한 번이고 상시 안내는 없다", async () => {
    const h = harness({ pid: 99 });
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(sideEffects(h.calls)).toEqual(["sigterm:99"]);
    expect(h.out.join("")).toContain("pid 99");
    expect(h.out.join("")).not.toContain("로그인");
  });

  it("U-49 상시 모드면 다음 로그인 때 다시 시작된다는 것과 uninstall을 안내한다", async () => {
    const h = harness({ installed: true, pid: 99 });
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(sideEffects(h.calls)).toEqual(["sigterm:99"]);
    expect(h.out.join("")).toContain("다음 로그인 때 다시 시작");
    expect(h.out.join("")).toContain("sponge gateway uninstall");
  });

});

describe("gateway status — 2단계 표시 (D2·D4·D8)", () => {
  it("V-93 새 사유 종류를 건수와 함께 구분해 보여준다", async () => {
    const h = harness({ pid: 99, query: okQuery([{ kind: "service" }, { kind: "run", runs: 2 }, { kind: "maintenance", jobs: 1 }]) });
    await handleGatewayCommand(["status"], h.deps);
    const text = h.out.join("");
    expect(text).toContain("상시 모드 (OS 서비스)");
    expect(text).toContain("실행 중인 작업 2건");
    expect(text).toContain("시스템 작업 진행 중 1건");
    expect(text).not.toContain("유지보수 작업");
  });

  it("V-95 서비스 정의는 있는데 응답한 Gateway에 service 사유가 없으면 갱신을 안내한다", async () => {
    const h = harness({ installed: true, pid: 99, query: okQuery([{ kind: "cron", jobs: 1 }]) });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    expect(h.out.join("")).toMatch(/서비스로 뜬 것이 아니거나 서비스 정의가 이전 형식[\s\S]*sponge gateway install/);
  });

  it("V-96 서비스 정의는 없는데 service 사유가 있어도 예외 없이 보여준다 (표지만 준 격리 Gateway)", async () => {
    const h = harness({ pid: 99, query: okQuery([{ kind: "service" }]) });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    expect(h.out.join("")).toContain("세션 모드");
    expect(h.out.join("")).toContain("상시 모드 (OS 서비스)");
    expect(h.out.join("")).not.toContain("이전 형식");
  });

  it("설정 파일이 파손됐으면 status·start·restart가 한 줄 알리고 종료 코드는 그대로다", async () => {
    const notice = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";
    for (const pid of [99, undefined]) {
      const status = harness({ pid, corruptConfigNotice: notice });
      expect(await handleGatewayCommand(["status"], status.deps)).toBe(0);
      expect(status.out.join("")).toContain(`⚠ ${notice}`);
      for (const sub of ["start", "restart"]) {
        const h = harness({ pid, corruptConfigNotice: notice });
        expect(await handleGatewayCommand([sub], h.deps)).toBe(0);
        expect(h.err.join("")).toContain(`[sponge] ⚠ ${notice}`);
      }
    }
    for (const sub of ["status", "start", "restart"]) {
      const clean = harness({ pid: 99 });
      await handleGatewayCommand([sub], clean.deps);
      expect([...clean.out, ...clean.err].join("")).not.toContain("설정 파일");
    }
  });

  describe("로그 파일 쓰기 실패 (T-513)", () => {
    const withErrors = (logWriteErrors: number | undefined): GatewayStatusQuery => ({
      kind: "ok",
      status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [{ kind: "cron", jobs: 1 }], ...(logWriteErrors !== undefined ? { logWriteErrors } : {}) },
    });
    const warningLines = (out: string[]): string[] =>
      out.join("").split("\n").filter((line) => line.trimStart().startsWith("⚠") && line.includes(LOG));

    it("LW-50 실패가 있으면 횟수와 로그 경로를 담은 ⚠ 한 줄 — ko·en", async () => {
      const ko = harness({ pid: 99, query: withErrors(4) });
      expect(await handleGatewayCommand(["status"], ko.deps)).toBe(0);
      const koLines = warningLines(ko.out);
      expect(koLines).toHaveLength(1);
      expect(koLines[0]).toContain("4");

      const en = harness({ pid: 99, query: withErrors(4) }, { text: spongeText("en") });
      expect(await handleGatewayCommand(["status"], en.deps)).toBe(0);
      const enLines = warningLines(en.out);
      expect(enLines).toHaveLength(1);
      expect(enLines[0]).toContain("4");
      expect(en.out.join("")).not.toMatch(/[가-힣]/);
    });

    it("LW-51·LW-52 0 이거나 칸이 없으면(옛 Gateway) 줄이 없고 출력이 실패 없는 응답과 같다", async () => {
      const baseline = harness({ pid: 99, query: withErrors(undefined) });
      await handleGatewayCommand(["status"], baseline.deps);
      for (const value of [0, undefined]) {
        const h = harness({ pid: 99, query: withErrors(value) });
        await handleGatewayCommand(["status"], h.deps);
        expect(warningLines(h.out), String(value)).toEqual([]);
        expect(h.out.join(""), String(value)).toBe(baseline.out.join(""));
        expect(h.out.join(""), String(value)).not.toContain("sponge gateway restart");
      }
    });

    it("LW-53 Gateway 가 꺼져 있거나 응답을 읽지 못하면 줄이 없다", async () => {
      for (const world of [{ pid: undefined }, { pid: 99, query: { kind: "incompatible" } as GatewayStatusQuery }]) {
        const h = harness(world);
        await handleGatewayCommand(["status"], h.deps);
        expect(warningLines(h.out)).toEqual([]);
      }
    });

    it("LW-54 설정 파손 경고와 함께 와도 두 ⚠ 줄이 모두 나온다", async () => {
      const notice = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";
      const h = harness({ pid: 99, query: withErrors(2), corruptConfigNotice: notice });
      await handleGatewayCommand(["status"], h.deps);
      expect(warningLines(h.out)).toHaveLength(1);
      expect(h.out.join("")).toContain(`⚠ ${notice}`);
    });
  });

  describe("프로젝트 목록을 못 읽음 (T-1520)", () => {
    const registryQuery = (unreadable: boolean): GatewayStatusQuery => ({
      kind: "ok",
      status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], ...(unreadable ? { projectRegistryUnreadable: true as const } : {}) },
    });
    const REGISTRY = "/tmp/x/state/projects.json";
    const registryLines = (out: string[]): string[] =>
      out.join("").split("\n").filter((line) => line.trimStart().startsWith("⚠") && line.includes(REGISTRY));

    it("G1 칸이 true 면 CLI 데이터 폴더의 projects.json 경로를 담은 ⚠ 한 줄 — ko·en", async () => {
      for (const text of [spongeText("ko"), spongeText("en")]) {
        const h = harness({ pid: 99, query: registryQuery(true) }, { env: { SPONGE_DATA_DIR: "/tmp/x" }, text });
        expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
        expect(registryLines(h.out)).toHaveLength(1);
      }
    });

    it("G2 칸이 없으면 그 줄이 없다", async () => {
      const h = harness({ pid: 99, query: registryQuery(false) }, { env: { SPONGE_DATA_DIR: "/tmp/x" } });
      await handleGatewayCommand(["status"], h.deps);
      expect(registryLines(h.out)).toEqual([]);
      expect(h.out.join("")).not.toContain("projects.json");
    });
  });

  describe("형식 때문에 읽기 전용인 파일 (T-1760)", () => {
    const files = [
      { path: "/s/sponge.config.json", kind: "version" as const },
      { path: "/s/p/skill-approvals.json", kind: "version" as const, consequence: "project_skills_off" as const },
      { path: "/s/projects.json", kind: "fields" as const },
      { path: "/s/p/cron.json", kind: "older" as const },
    ];
    const query = (extra: Partial<GatewayStatusPayload>): GatewayStatusQuery => ({
      kind: "ok",
      status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], ...extra },
    });
    const notice = (locale: "ko" | "en"): string =>
      gatewayText(locale).newerFormatFiles(
        files.map(({ path, kind, consequence }) => ({ path, newer: { kind }, ...(consequence ? { consequence } : {}) })),
      );

    it("T-1760 CL-1 채널의 기동 알림과 같은 문장이 한 번 — 세 묶음, 스킬 꺼짐은 승인 기록 줄에만 — ko·en", async () => {
      for (const locale of ["ko", "en"] as const) {
        const h = harness({ pid: 99, query: query({ newerFormatFiles: files }) }, { text: spongeText(locale) });
        expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
        const expected = notice(locale);
        expect(expected.split("\n\n")).toHaveLength(3);
        expect(h.out.join("").split(expected)).toHaveLength(2);
        const tail = CATALOGS[locale].gateway.newerFormatSkillsOff;
        expect(h.out.join("").split("\n").filter((line) => line.includes(tail))).toEqual([
          `- /s/p/skill-approvals.json${tail}`,
        ]);
      }
    });

    it("T-1760 CL-3 칸이 없으면(정상·옛 Gateway) 그 문장이 없다", async () => {
      const h = harness({ pid: 99, query: query({}) });
      expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
      for (const file of files) expect(h.out.join("")).not.toContain(file.path);
      expect(h.out.join("")).not.toContain("읽기 전용");
    });

    it("T-1760 CL-4 프로젝트 목록 경고 바로 다음에 나온다", async () => {
      const h = harness(
        { pid: 99, query: query({ projectRegistryUnreadable: true, newerFormatFiles: files }) },
        { env: { SPONGE_DATA_DIR: "/tmp/x" } },
      );
      await handleGatewayCommand(["status"], h.deps);
      const registry = spongeText("ko").gateway.status.projectRegistryUnreadable("/tmp/x/state/projects.json");
      expect(h.out.join("").split(`${registry}\n${notice("ko")}\n`)).toHaveLength(2);
    });
  });

  describe("대화 기록·세션 파일 쓰기 실패 (T-1544)", () => {
    const storeQuery = (counts: { transcriptWriteErrors?: number; sessionStoreWriteErrors?: number }): GatewayStatusQuery => ({
      kind: "ok",
      status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], projectRegistryUnreadable: true as const, ...counts },
    });
    const KO = spongeText("ko").gateway;
    const both = { transcriptWriteErrors: 3, sessionStoreWriteErrors: 4 };

    it("SW-50 실행 중이고 두 칸이 있으면 프로젝트 목록 경고와 함께 저장소 경고 두 줄 — 각 줄에 횟수와 로그 경로", async () => {
      const h = harness({ pid: 99, query: storeQuery(both) }, { env: { SPONGE_DATA_DIR: "/tmp/x" } });
      expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
      const out = h.out.join("");
      const lines = formatStoreWriteErrorWarnings(KO, both, LOG);
      expect(lines).toHaveLength(2);
      for (const line of lines) expect(out.split(line)).toHaveLength(2);
      expect(out).toContain("/tmp/x/state/projects.json");
    });

    it("SW-52 Gateway 가 꺼져 있거나 응답을 해석할 수 없으면 저장소 경고 줄이 없다", async () => {
      const lines = formatStoreWriteErrorWarnings(KO, both, LOG);
      const down = harness({ pid: undefined, query: storeQuery(both) });
      await handleGatewayCommand(["status"], down.deps);
      const incompatible = harness({ pid: 99, query: { kind: "incompatible" } });
      await handleGatewayCommand(["status"], incompatible.deps);
      for (const h of [down, incompatible]) {
        for (const line of lines) expect(h.out.join("")).not.toContain(line);
      }
    });

    it("SW-53 포매터 — 칸마다 한 줄(횟수·로그 경로, 자리표시 없음), 없거나 0 이면 빈 배열 — ko·en", () => {
      for (const locale of ["ko", "en"] as const) {
        const text = spongeText(locale).gateway;
        const lines = formatStoreWriteErrorWarnings(text, both, LOG);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain("3");
        expect(lines[1]).toContain("4");
        for (const line of lines) {
          expect(line).toContain(LOG);
          expect(line).not.toContain("{{");
        }
        expect(formatStoreWriteErrorWarnings(text, { sessionStoreWriteErrors: 1 }, LOG)).toHaveLength(1);
        expect(formatStoreWriteErrorWarnings(text, {}, LOG)).toEqual([]);
        expect(formatStoreWriteErrorWarnings(text, { transcriptWriteErrors: 0, sessionStoreWriteErrors: 0 }, LOG)).toEqual([]);
      }
      expect(formatStoreWriteErrorWarnings(spongeText("en").gateway, { transcriptWriteErrors: 1 }, LOG)[0]).not.toMatch(/[가-힣]/);
    });
  });

  describe("모델 프로필 상태 쓰기 실패 (T-1582)", () => {
    const KO = spongeText("ko").gateway;

    it("PSW-50 실행 중이고 칸이 있으면 gateway status 에 프로필 상태 경고 줄이 정확히 한 번 — 횟수와 로그 경로", async () => {
      const h = harness(
        { pid: 99, query: { kind: "ok", status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [], profileStoreWriteErrors: 2 } } },
      );
      expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
      const [line] = formatStoreWriteErrorWarnings(KO, { profileStoreWriteErrors: 2 }, LOG);
      expect(line).toBeDefined();
      expect(h.out.join("").split(line!)).toHaveLength(2);
    });

    it("PSW-53 포매터 — 세 칸이면 세 줄, 이 칸만이면 한 줄(횟수·로그 경로, 자리표시 없음), 없거나 0 이면 빈 배열 — ko·en", () => {
      for (const locale of ["ko", "en"] as const) {
        const text = spongeText(locale).gateway;
        expect(
          formatStoreWriteErrorWarnings(text, { transcriptWriteErrors: 1, sessionStoreWriteErrors: 2, profileStoreWriteErrors: 7 }, LOG),
        ).toHaveLength(3);
        const only = formatStoreWriteErrorWarnings(text, { profileStoreWriteErrors: 7 }, LOG);
        expect(only).toHaveLength(1);
        expect(only[0]).toContain("7");
        expect(only[0]).toContain(LOG);
        expect(only[0]).not.toContain("{{");
        expect(formatStoreWriteErrorWarnings(text, { profileStoreWriteErrors: 0 }, LOG)).toEqual([]);
      }
      expect(formatStoreWriteErrorWarnings(spongeText("en").gateway, { profileStoreWriteErrors: 1 }, LOG)[0]).not.toMatch(/[가-힣]/);
    });
  });

  it("V-91 1단계 Gateway의 응답(해석 불가)은 버전이 다른 Gateway로 읽고 restart를 안내한다", async () => {
    const h = harness({ pid: 99, query: { kind: "incompatible" } });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    expect(h.out.join("")).toContain("sponge gateway restart");
  });
});

describe("gateway install — 실행 중인 Gateway를 먼저 내린다 (D7)", () => {
  it("V-78·V-82 실행 중이면 SIGTERM → 종료 확인 → 설치 순서다 (세션·상시 모두)", async () => {
    for (const installed of [false, true]) {
      const h = harness({ installed, pid: 99 });
      expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
      expect(h.calls).toEqual(["sigterm:99", `wait-stopped:99:${String(GATEWAY_STOP_TIMEOUT_MS)}`, "install", `wait-up:${String(GATEWAY_UP_TIMEOUT_MS)}`]);
      expect(h.out.join("")).toContain("먼저 종료했습니다");
    }
  });

  it("V-79 종료가 확인되지 않으면 설치하지 않고 실패하며 pid와 수동 종료 방법을 알린다", async () => {
    const h = harness({ pid: 99, diesOnStop: false });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.calls).not.toContain("install");
    expect(h.specs).toEqual([]);
    expect(h.err.join("")).toContain("pid 99");
    expect(h.err.join("")).toContain("kill 99");
  });

  it("V-80·V-81 꺼져 있으면(stale pid 포함) 시그널 없이 바로 설치한다", async () => {
    const h = harness();
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
    expect(h.calls).toEqual(["install", `wait-up:${String(GATEWAY_UP_TIMEOUT_MS)}`]);
  });

  it("V-83 미지원 플랫폼은 Gateway를 내리지 않고 거부한다", async () => {
    const h = harness({ pid: 99 }, { platform: "win32" });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.world.pid).toBe(99);
    expect(h.err.join("")).toContain("지원하지 않는 플랫폼");
  });

  it("V-84 종료 확인 상한은 restart와 같은 상수다", async () => {
    const install = harness({ pid: 99 });
    await handleGatewayCommand(["install"], install.deps);
    const restart = harness({ pid: 99 });
    await handleGatewayCommand(["restart"], restart.deps);
    const waited = (calls: string[]) => calls.find((c) => c.startsWith("wait-stopped:"));
    expect(waited(restart.calls)).toBe(`wait-stopped:99:${String(GATEWAY_STOP_TIMEOUT_MS)}`);
    expect(waited(install.calls)).toBe(waited(restart.calls));
  });
});

describe("gateway install — API 키 줄이 실제 설정 파일 위치를 보인다", () => {
  it("T-352 SPONGE_DATA_DIR 로 옮긴 데이터 폴더의 설정 파일을 install 안내의 API 키 줄이 보인다", async () => {
    const h = harness({}, { env: { PATH: "/p", SPONGE_DATA_DIR: "/d" } });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
    const out = h.out.join("");
    expect(out).toContain("/d/config/sponge.config.json");
    expect(out).not.toContain("~/.sponge/config/sponge.config.json");
  });

  it("T-352 SPONGE_DATA_DIR 가 없으면 홈 아래 기본 데이터 폴더의 설정 파일을 보인다", async () => {
    const h = harness({}, { env: { PATH: "/p" }, homeDir: "/home/u" });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
    expect(h.out.join("")).toContain("/home/u/.sponge/config/sponge.config.json");
  });
});

/** macOS 보호 폴더(Documents) 아래에 설치된 환경. */
const PROTECTED = {
  homeDir: "/Users/u",
  env: { PATH: "/p", HOME: "/Users/u" },
  spongeBinPath: "/Users/u/Documents/sponge/bin/sponge.js",
};

describe("gateway install — 등록 뒤 Gateway 의 응답을 확인한다", () => {
  it("C9 응답하면 0 이고 안내 전체가 나온다 — stderr 는 비어 있다", async () => {
    const h = harness();
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
    expect(h.err.join("")).toBe("");
    expect(h.out.join("")).toContain("상시 모드입니다");
  });

  it("C10 등록했지만 응답이 없으면 1 이고, 등록 경로·로그 경로·되돌리는 명령을 알리며 서비스를 제거하지 않는다", async () => {
    const h = harness({ comesUp: false });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.out.join("")).toBe(`[sponge] Gateway 서비스를 등록했습니다: ${DEFINITION}\n`);
    const err = h.err.join("");
    expect(err).toContain("서비스를 등록했지만 Gateway가 15초 안에 응답하지 않았습니다");
    expect(err).toContain("/home/u/.sponge/logs/daemon.log");
    expect(err).toContain("sponge gateway uninstall");
    expect(h.calls).not.toContain("uninstall");
    // 보호 폴더 밖이면 그 안내는 없다.
    expect(err).not.toContain("보호 폴더");
  });

  it("C11 포트는 열렸지만 status 가 답하지 않으면 1 이다", async () => {
    const h = harness({ silent: true });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.err.join("")).toContain("응답하지 않았습니다");
  });

  it("C12 방금 내린 Gateway 의 pid 만 응답하면 새 서비스의 응답으로 읽지 않는다", async () => {
    // 내려간 척하지만 같은 pid 가 계속 답한다 — 새 서비스는 뜨지 않는다.
    const h = harness({ pid: 99, comesUp: false, responderPid: 99 });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.err.join("")).toContain("응답하지 않았습니다");
  });

  it("C13 macOS 에서 보호 폴더 아래이고 응답이 없으면 그 폴더와 벗어나는 방법을 알린다", async () => {
    const h = harness({ comesUp: false }, PROTECTED);
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    const err = h.err.join("");
    expect(err).toContain("macOS 보호 폴더(/Users/u/Documents)");
    expect(err).toContain("전체 디스크 접근 권한");
  });

  it("C14 Linux 에서는 같은 경로여도 보호 폴더 안내가 없다", async () => {
    const h = harness({ comesUp: false }, { ...PROTECTED, platform: "linux" });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.err.join("")).not.toContain("보호 폴더");
  });

  it("C15 보호 폴더 아래여도 응답하면(권한을 준 사용자) 안내 없이 0 이다", async () => {
    const h = harness({}, PROTECTED);
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
    expect(h.out.join("") + h.err.join("")).not.toContain("보호 폴더");
  });

  it("C16 영어 화면의 실패 보고와 보호 폴더 안내에 한글이 없다", async () => {
    const h = harness({ comesUp: false }, { ...PROTECTED, text: spongeText("en") });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    const err = h.err.join("");
    expect(err).toContain("did not answer within 15 seconds");
    expect(err).toContain("macOS protected folder (/Users/u/Documents)");
    expect(/[가-힣]/.test(err)).toBe(false);
  });
});

describe("gateway install · uninstall (U-56 — 나머지는 S-84 골든이 지킨다)", () => {
  it("매니저가 unsupported를 돌려주면(win32) 거부 메시지와 종료 코드 1이다", async () => {
    const h = harness(
      {},
      { platform: "win32" },
      {
        install: async () => ({ ok: true, value: { status: "unsupported", platform: "win32" } }),
        uninstall: async () => ({ ok: true, value: { status: "unsupported", platform: "win32" } }),
      },
    );
    for (const sub of ["install", "uninstall"]) {
      expect(await handleGatewayCommand([sub], h.deps)).toBe(1);
    }
    expect(h.err.join("")).toContain("지원하지 않는 플랫폼");
  });
});

describe("buildDaemonSpec — 서비스 정의 입력", () => {
  it("데이터 디렉토리를 작업 디렉토리로 쓰고 허용 env만 담는다", () => {
    const spec = buildDaemonSpec({
      ...harness().deps,
      env: { SPONGE_DATA_DIR: "/d", PORT: "3100", PATH: "/p", HOME: "/home/u", SPONGE_WORKING_DIR: "/cwd" },
    });
    expect(spec.workingDir).toBe("/d");
    expect(spec.logPath).toBe(path.join("/d", "logs", "daemon.log"));
    expect(spec.env).toEqual({ SPONGE_DATA_DIR: "/d", PORT: "3100", PATH: "/p" });
  });

  it("SPONGE_DATA_DIR·PORT가 없으면 키를 생략하고 ~/.sponge를 쓴다", () => {
    const spec = buildDaemonSpec({ ...harness().deps, env: { PATH: "/p" } });
    expect(spec.workingDir).toBe(path.join("/home/u", ".sponge"));
    expect(spec.env).toEqual({ PATH: "/p" });
  });

  it("셸에 API 키·토큰이 있어도 spec에도 stdout에도 실리지 않는다", async () => {
    const secrets = {
      ANTHROPIC_API_KEY: "sk-secret",
      OPENAI_API_KEY: "openai-secret",
      GOOGLE_API_KEY: "g-secret",
      SPONGE_GATEWAY_TOKEN: "tok-secret",
    };
    const h = harness({}, { env: { PATH: "/p", ...secrets } });
    await handleGatewayCommand(["install"], h.deps);
    expect(Object.keys(h.specs[0]!.env).sort()).toEqual(["PATH"]);
    const printed = h.out.join("") + h.err.join("");
    for (const value of Object.values(secrets)) expect(printed).not.toContain(value);
  });

  describe("상대 SPONGE_DATA_DIR (T-2339)", () => {
    const abs = path.resolve("rel-data");
    const log = path.join(abs, "logs", "daemon.log");
    const relative = () =>
      buildDaemonSpec({ ...harness().deps, env: { SPONGE_DATA_DIR: "./x/../rel-data", PORT: "3100", PATH: "/p" } });

    it("작업 폴더·로그 경로·환경 값이 명령을 친 폴더 기준 절대 경로다", () => {
      const spec = relative();
      expect(spec.workingDir).toBe(abs);
      expect(spec.logPath).toBe(log);
      expect(spec.env).toEqual({ SPONGE_DATA_DIR: abs, PORT: "3100", PATH: "/p" });
    });

    it("launchd 정의 글에 절대 경로가 적힌다", () => {
      const plist = renderLaunchdPlist(relative());
      for (const [key, value] of [
        ["WorkingDirectory", abs],
        ["SPONGE_DATA_DIR", abs],
        ["StandardOutPath", log],
        ["StandardErrorPath", log],
      ]) {
        expect(plist).toMatch(new RegExp(`<key>${key}</key>\\s*<string>${value!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</string>`));
      }
    });

    it("systemd 정의 글에 절대 경로가 적힌다", () => {
      const lines = renderSystemdUnit(relative()).split("\n");
      expect(lines).toEqual(
        expect.arrayContaining([
          `WorkingDirectory=${abs}`,
          `StandardOutput=append:${log}`,
          `StandardError=append:${log}`,
          `Environment="SPONGE_DATA_DIR=${abs}"`,
        ]),
      );
    });

    it("이미 절대 경로인 값은 글자 그대로다", () => {
      const spec = buildDaemonSpec({ ...harness().deps, env: { SPONGE_DATA_DIR: "/a/./b/" } });
      expect(spec.workingDir).toBe("/a/./b/");
      expect(spec.env["SPONGE_DATA_DIR"]).toBe("/a/./b/");
      expect(spec.logPath).toBe(path.join("/a/./b/", "logs", "daemon.log"));
    });

    it("빈 값은 현재 폴더가 되지 않는다", () => {
      const spec = buildDaemonSpec({ ...harness().deps, env: { SPONGE_DATA_DIR: "", PATH: "/p" } });
      expect(spec.env).toEqual({ PATH: "/p" });
      expect(spec.workingDir).not.toBe(process.cwd());
      expect(spec.logPath).not.toBe(path.resolve("logs", "daemon.log"));
    });
  });

  it("node 와 bin/sponge.js 경로를 그대로 넘긴다", () => {
    const spec = buildDaemonSpec(harness().deps);
    expect([spec.nodePath, spec.entryPath]).toEqual(["/usr/local/bin/node", "/opt/sponge/bin/sponge.js"]);
  });
});

describe("queryGatewayStatus — status RPC 해석", () => {
  const ok = { ok: true, uptime: 1, activeSessions: 0, pid: 55, keepAlive: [{ kind: "telegram" }] };

  it("status 메서드를 상한 시간·probe 표시와 함께 한 번 보내고 계약을 통과한 값을 돌려준다", async () => {
    const seen: unknown[][] = [];
    const result = await queryGatewayStatus("ws://localhost:3999", async (...args) => {
      seen.push(args);
      return ok;
    });
    expect(seen).toEqual([["ws://localhost:3999", "status", {}, { timeoutMs: STATUS_RPC_TIMEOUT_MS, probe: true }]]);
    expect(result).toEqual({ kind: "ok", status: { uptime: 1, activeSessions: 0, pid: 55, keepAlive: [{ kind: "telegram" }] } });
  });

  it("연결 실패·타임아웃은 던지지 않고 unreachable이다", async () => {
    const result = await queryGatewayStatus("ws://localhost:3999", async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(result).toEqual({ kind: "unreachable" });
  });

  it("응답은 왔지만 pid·keepAlive를 모르는 이전 빌드는 incompatible(재료 없음)이다", async () => {
    const result = await queryGatewayStatus("ws://localhost:3999", async () => ({ ok: true, uptime: 1, activeSessions: 0 }));
    expect(result).toEqual({ kind: "incompatible" });
  });
});

// ── S-84 골든 — 동작/문구 분리(3단계 D7) 전에 기준 커밋 181d610의 출력으로 고정했다 ──────────

const failManager = (key: keyof GatewayCommandManager): Partial<GatewayCommandManager> => ({
  [key]: async () => ({ ok: false, error: "boom" }),
});

const GOLDEN: Array<[string, string, Partial<World>, Partial<GatewayCommandDeps>, Partial<GatewayCommandManager>]> = [
  ["install macOS 성공", "install", {}, {}, {}],
  ["install Linux 성공", "install", {}, { platform: "linux" }, {}],
  ["install 실행 중인 세션 Gateway를 먼저 내린다", "install", { pid: 41 }, {}, {}],
  ["install 종료 못 함", "install", { pid: 41, diesOnStop: false }, {}, {}],
  ["install 미지원 플랫폼", "install", {}, { platform: "win32" }, {}],
  ["install 매니저 실패", "install", {}, {}, failManager("install")],
  ["G-N1 install 기동 뒤 무응답", "install", { comesUp: false }, {}, {}],
  ["G-N2 install 보호 폴더 · 무응답", "install", { comesUp: false }, PROTECTED, {}],
  ["uninstall 성공", "uninstall", { installed: true }, {}, {}],
  [
    "uninstall 등록 없음",
    "uninstall",
    {},
    {},
    { uninstall: async () => ({ ok: true, value: { status: "not-installed" } }) },
  ],
  ["uninstall 실패", "uninstall", { installed: true }, {}, failManager("uninstall")],
  ["start 꺼짐 → 기동 성공", "start", {}, {}, {}],
  ["start 이미 실행 중", "start", { pid: 41 }, {}, {}],
  ["start 기동 뒤 무응답", "start", { comesUp: false }, {}, {}],
  ["start 상시 서비스 시작", "start", { installed: true }, {}, {}],
  ["start 서비스 시작 실패", "start", { installed: true }, {}, failManager("start")],
  ["restart 실행 중 → 성공", "restart", { pid: 41 }, {}, {}],
  ["restart 꺼져 있음", "restart", {}, {}, {}],
  ["restart 종료 못 함", "restart", { pid: 41, diesOnStop: false }, {}, {}],
  ["restart 상시 재시작", "restart", { pid: 41, installed: true }, {}, {}],
  ["restart 응답 없음", "restart", { pid: 41, comesUp: false }, {}, {}],
];

describe("S-84 D7 gateway 명령 출력 골든", () => {
  it.each(GOLDEN)("S-84 D7 %s", async (_name, sub, world, overrides, manager) => {
    const h = harness(world, overrides, manager);
    const code = await handleGatewayCommand([sub], h.deps);
    expect({ code, stdout: h.out.join(""), stderr: h.err.join(""), calls: h.calls }).toMatchSnapshot();
  });
});

describe("S-85 D7 동작은 결과를 값으로 돌려주고 출력하지 않는다", () => {
  it("S-85 installService — 성공·안 내려감·실패가 구별된다", async () => {
    const ok = harness({ pid: 41 });
    expect(await installService(ok.deps)).toMatchObject({ status: "installed", stoppedPid: 41, definitionPath: DEFINITION });
    const stuck = harness({ pid: 41, diesOnStop: false });
    expect(await installService(stuck.deps)).toEqual({ status: "stuck", pid: 41 });
    expect(stuck.calls).not.toContain("install");
    const failed = harness({}, {}, failManager("install"));
    expect(await installService(failed.deps)).toEqual({ status: "failed", error: "boom" });
    const unsupported = harness({}, { platform: "win32" });
    expect(await installService(unsupported.deps)).toEqual({ status: "unsupported" });
    for (const h of [ok, stuck, failed, unsupported]) expect([...h.out, ...h.err]).toEqual([]);
  });

  it("S-85 uninstallService", async () => {
    const ok = harness({ installed: true });
    expect(await uninstallService(ok.deps)).toEqual({ status: "removed", definitionPath: "/p" });
    const failed = harness({}, {}, failManager("uninstall"));
    expect(await uninstallService(failed.deps)).toEqual({ status: "failed", error: "boom" });
    expect([...ok.out, ...ok.err, ...failed.out, ...failed.err]).toEqual([]);
  });

  it("S-85 ensureGatewayRunning·restartGateway", async () => {
    const session = harness();
    expect(await ensureGatewayRunning(session.deps)).toEqual({ status: "started", mode: "session", pid: 200 });
    const silent = harness({ comesUp: false });
    expect(await ensureGatewayRunning(silent.deps)).toMatchObject({ status: "failed", failure: { kind: "timeout", mode: "session" } });
    const restarted = harness({ pid: 41 });
    expect(await restartGateway(restarted.deps)).toEqual({
      status: "ensured",
      stoppedPid: 41,
      result: { status: "started", mode: "session", pid: 200 },
    });
    const stuck = harness({ pid: 41, diesOnStop: false });
    expect(await restartGateway(stuck.deps)).toEqual({ status: "stuck", pid: 41 });
    for (const h of [session, silent, restarted, stuck]) expect([...h.out, ...h.err]).toEqual([]);
  });
});

// ── 4단계 — 판정 상태별 동작 (design-stage4 §3 "명령별 동작") ─────────────────────────────

const P = 41;
const R = 4202;
const FOREIGN_ELEMENTS = [`pid ${String(R)}`, "이 데이터 디렉토리의 Gateway가 아닙니다", `kill ${String(R)}`, "PORT"];
const INCOMPATIBLE_ELEMENTS = ["버전이 다른 Gateway", "sponge gateway restart"];

async function run(sub: string, world: Partial<World>) {
  const h = harness(world);
  const code = await handleGatewayCommand([sub], h.deps);
  return { h, code, out: h.out.join(""), err: h.err.join("") };
}

describe("gateway start — 상태별 (4단계 D1·D2·D3)", () => {
  it("T-97 running이면 '이미 실행 중 (pid N)'이고 띄우지 않는다", async () => {
    const { h, code, out } = await run("start", { pid: P });
    expect(code).toBe(0);
    expect(out).toBe(`[sponge] Gateway가 이미 실행 중입니다 (pid ${String(P)}).\n`);
    expect(h.calls).toEqual([]);
  });

  // T-131 D4·D6: 버전이 다른 Gateway 에는 붙지 않는다 — 진행 중인 일을 모르면 안내 후 1(전에는 '이미 실행 중' 0).
  it("T-98 버전이 다른 Gateway면 '이미 실행 중'이 아니라 안내 후 1이고 아무것도 하지 않는다", async () => {
    const { h, code, out, err } = await run("start", { pid: P, query: { kind: "incompatible" } });
    expect(code).toBe(1);
    expect(out).not.toContain("이미 실행 중");
    for (const element of INCOMPATIBLE_ELEMENTS) expect(err).toContain(element);
    expect(err).toContain("알 수 없어");
    expect(h.calls).toEqual([]);
  });

  it("C5-3 start: 버전이 다른 Gateway가 유휴면 내리고 지금 빌드로 띄운다", async () => {
    const { h, code, out } = await run("start", {
      pid: P,
      query: { kind: "incompatible", gatewayProtocol: OTHER_PROTOCOL, activity: { activeRuns: 0, clients: 0 } },
      queryAfterLaunch: okQuery([]),
    });
    expect(code).toBe(0);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`, "spawn"]);
    expect(out).toContain("지금 버전으로 다시 시작합니다");
    expect(out).toContain(`Gateway 종료 (pid ${String(P)})`);
    expect(out).toContain("시작했습니다 (pid 200)");
  });

  it("T-99 응답 없던 Gateway가 답하면 '이미 실행 중'이고 띄우지 않는다", async () => {
    const { h, code, out } = await run("start", { pid: P, silent: true, tick: (clock, w) => (w.silent = clock < 1_500) });
    expect(code).toBe(0);
    expect(out).toContain(`이미 실행 중입니다 (pid ${String(P)})`);
    expect(h.calls).toEqual([]);
  });

  it("T-100 응답 없는 Gateway가 15초 동안 그대로면 restart를 안내하고 실패한다 — 띄우지도 내리지도 않는다", async () => {
    const { h, code, err } = await run("start", { pid: P, silent: true });
    expect(code).toBe(1);
    expect(err).toContain("sponge gateway restart");
    expect(err).toContain(`pid ${String(P)}`);
    expect(h.calls).toEqual([]);
    expect(h.world.pid).toBe(P);
  });

  it("T-101 D2 남의 Gateway가 답하면 띄우지 않고 거부한다", async () => {
    const { h, code, err } = await run("start", { responderPid: R });
    expect(code).toBe(1);
    for (const element of FOREIGN_ELEMENTS) expect(err).toContain(element);
    expect(h.calls).toEqual([]);
  });

  it("T-102 Gateway가 아닌 프로그램이 포트를 쓰면 띄우지 않고 실패한다", async () => {
    const { h, code, err } = await run("start", { portTaken: true });
    expect(code).toBe(1);
    expect(err).toContain("3000");
    expect(err).toContain("Gateway가 아닌 다른 프로그램");
    expect(err).toContain("PORT");
    expect(h.calls).toEqual([]);
  });

  it("T-103 F4 '시작했습니다'의 pid는 응답한 Gateway의 pid다", async () => {
    const { h, code, out } = await run("start", { nextPid: 1234 });
    expect(code).toBe(0);
    expect(out).toBe("[sponge] Gateway를 시작했습니다 (pid 1234) · 세션 모드\n  끄려면: sponge gateway stop\n");
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-104 상시 모드면 서비스를 시작한다", async () => {
    const { h, code, out } = await run("start", { installed: true });
    expect(code).toBe(0);
    expect(out).toContain("상시 모드");
    expect(h.calls).toEqual(["service-start"]);
  });

  it("T-105 띄운 것이 곧바로 끝나면 기다리지 않고 원인 줄과 두 로그 경로를 낸다", async () => {
    const cause = "[sponge] Gateway를 시작할 수 없습니다: 포트 3000을 이미 다른 프로세스가 쓰고 있습니다 (EADDRINUSE)";
    const { h, code, err } = await run("start", { comesUp: false, childExitsAfterMs: 0, bootLogTail: [cause] });
    expect(code).toBe(1);
    expect(h.elapsed()).toBeLessThanOrEqual(300);
    expect(err).toContain(cause);
    expect(err).toContain(BOOT_LOG);
    expect(err).toContain(LOG);
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-106 15초 동안 답이 없으면 기존 안내에 부트 로그 줄과 경로가 더해진다", async () => {
    const { code, err } = await run("start", { comesUp: false, bootLogTail: ["마지막 줄"] });
    expect(code).toBe(1);
    expect(err).toContain(`[sponge] Gateway 시작에 실패했습니다. 로그를 확인하세요: ${LOG}\n`);
    expect(err).toContain("│ 마지막 줄");
    expect(err).toContain(`부트 로그: ${BOOT_LOG}`);
  });
});

describe("gateway status — 상태별 (4단계 D1·D2)", () => {
  it("T-108·T-110 running·unresponsive의 출력 구조는 그대로다", async () => {
    const running = await run("status", { pid: P, query: okQuery([{ kind: "cron", jobs: 2 }]) });
    expect(running.out).toBe(
      `[sponge] Gateway: 실행 중 (pid ${String(P)}) · 세션 모드\n  상주 사유: 예약 2건\n  로그: ${LOG}\n  끄려면: sponge gateway stop\n`,
    );
    const silent = await run("status", { pid: P, silent: true });
    expect(silent.out).toContain(`실행 중 (pid ${String(P)})`);
    expect(silent.out).toContain("조회 실패");
    expect(silent.code).toBe(0);
  });

  it("T-109 버전이 다른 Gateway는 같은 구조에 버전 불일치 문구다", async () => {
    const { code, out } = await run("status", { pid: P, query: { kind: "incompatible" } });
    expect(code).toBe(0);
    expect(out).toContain(`실행 중 (pid ${String(P)})`);
    for (const element of INCOMPATIBLE_ELEMENTS) expect(out).toContain(element);
    expect(out).not.toContain("이전 버전");
  });

  it("C5-7 status는 번호와 판정을 보이고 재시작하지 않는다 — 유휴면 다음 기동이 바꾼다고 말한다", async () => {
    const idle = await run("status", { pid: P, query: { kind: "incompatible", gatewayProtocol: OTHER_PROTOCOL, activity: { activeRuns: 0, clients: 0 } } });
    expect(idle.code).toBe(0);
    expect(idle.out).toContain(`Gateway 프로토콜 ${String(OTHER_PROTOCOL)} · 이 CLI ${String(DEFAULT_PROTOCOL_VERSION)}`);
    expect(idle.out).toContain("지금 버전으로 다시 시작합니다");
    expect(idle.h.calls).toEqual([]);
    const busy = await run("status", { pid: P, query: { kind: "incompatible", gatewayProtocol: OTHER_PROTOCOL, activity: { activeRuns: 3, clients: 0 } } });
    expect(busy.code).toBe(0);
    expect(busy.out).toContain("실행 중인 작업 3건");
    const notOurs = await run("status", { responderPid: R, query: { kind: "incompatible", gatewayProtocol: OTHER_PROTOCOL } });
    expect(notOurs.out).toContain("실행 중 아님");
    expect(notOurs.out).toContain("확인할 수 없어 멈추지 않습니다");
  });

  it("T-111 D2 남의 Gateway가 답하면 '실행 중 아님'과 ⚠ 줄이고, 그 Gateway의 사유를 보여주지 않는다", async () => {
    const { code, out } = await run("status", { responderPid: R, query: okQuery([{ kind: "telegram" }]) });
    expect(code).toBe(0);
    expect(out).toContain("실행 중 아님");
    expect(out).toMatch(new RegExp(`⚠[^\\n]*pid ${String(R)}[^\\n]*이 데이터 디렉토리의 Gateway가 아닙니다`));
    expect(out).not.toContain("상주 사유");
    expect(out).not.toContain("Telegram");
  });

  it("T-111 pid 파일의 프로세스가 살아 있는데 다른 pid가 답하면 남의 사유를 이 Gateway의 것으로 보여주지 않는다", async () => {
    const { out } = await run("status", { pid: P, responderPid: R, query: okQuery([{ kind: "telegram" }]) });
    expect(out).toContain(`실행 중 (pid ${String(P)})`);
    expect(out).toContain("조회 실패");
    expect(out).toContain(`pid ${String(R)}`);
    expect(out).not.toContain("Telegram");
  });

  it("T-112 Gateway가 아닌 프로그램이 포트를 쓰면 '실행 중 아님'과 ⚠ 줄이다", async () => {
    const { code, out } = await run("status", { portTaken: true });
    expect(code).toBe(0);
    expect(out).toContain("실행 중 아님");
    expect(out).toMatch(/⚠[^\n]*3000[^\n]*Gateway가 아닌 다른 프로그램/);
  });

  it("T-113 꺼져 있으면 지금과 같고 RPC를 보내지 않는다", async () => {
    const { h, out } = await run("status", {});
    expect(out).toBe(`[sponge] Gateway: 실행 중 아님 · 세션 모드\n  로그: ${LOG}\n  시작: sponge chat 또는 sponge gateway start\n`);
    expect(h.reads).toEqual([]);
  });

  it.each([
    ["running", { pid: P }],
    ["incompatible", { pid: P, query: { kind: "incompatible" } }],
    ["unresponsive", { pid: P, silent: true }],
    ["foreign", { responderPid: R }],
    ["port-taken", { portTaken: true }],
    ["off", {}],
  ] as Array<[string, Partial<World>]>)("T-114 status는 %s에서 아무것도 바꾸지 않는다", async (_state, world) => {
    const { h, code } = await run("status", world);
    expect(code).toBe(0);
    expect(h.calls).toEqual([]);
    expect(h.world.pid).toBe(world.pid);
  });
});

describe("gateway stop — 상태별 (4단계 D11-16)", () => {
  it.each([
    ["running", { pid: P }],
    ["incompatible", { pid: P, query: { kind: "incompatible" } }],
    ["unresponsive", { pid: P, silent: true }],
  ] as Array<[string, Partial<World>]>)("T-115 %s면 pid 파일의 프로세스에 SIGTERM 한 번이고 종료를 확인한다", async (_state, world) => {
    const { h, code, out } = await run("stop", world);
    expect(code).toBe(0);
    expect(h.calls).toEqual([`sigterm:${String(P)}`, `wait-stopped:${String(P)}:${String(GATEWAY_STOP_TIMEOUT_MS)}`]);
    expect(out).toBe(`[sponge] Gateway 종료 (pid ${String(P)}).\n`);
  });

  it("T-115 D11-16 종료가 확인되지 않으면 그렇게 말하고 실패한다", async () => {
    const { code, err } = await run("stop", { pid: P, diesOnStop: false });
    expect(code).toBe(1);
    expect(err).toContain(`pid ${String(P)}`);
    expect(err).toContain("아직 끝나지 않았습니다");
  });

  it("T-116 내릴 것이 없는데 남의 Gateway가 답하면 그 pid를 알린다 — 신호는 보내지 않는다", async () => {
    const { h, code, out } = await run("stop", { responderPid: R });
    expect(code).toBe(0);
    expect(out).toContain("실행 중인 Gateway가 없습니다");
    expect(out).toContain(`pid ${String(R)}`);
    expect(out).toContain(`kill ${String(R)}`);
    expect(h.calls).toEqual([]);
  });

  it("T-117 pid 파일의 프로세스만 내리고, 답하던 남의 Gateway는 건드리지 않고 알린다", async () => {
    const { h, code, out } = await run("stop", { pid: P, responderPid: R });
    expect(code).toBe(0);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`]);
    expect(out).toContain(`Gateway 종료 (pid ${String(P)})`);
    expect(out).toContain(`pid ${String(R)}`);
    expect(out).toContain("이 데이터 디렉토리의 것이 아닙니다");
  });

  it("T-118·T-119 포트만 쓰이고 있거나 꺼져 있으면 '없습니다' 한 줄이다", async () => {
    for (const world of [{ portTaken: true }, {}] as Array<Partial<World>>) {
      const { h, code, out } = await run("stop", world);
      expect(code).toBe(0);
      expect(out).toBe("[sponge] 실행 중인 Gateway가 없습니다.\n");
      expect(h.calls).toEqual([]);
    }
  });
});

describe("시작이 뒤따를 수 있는 멈춤은 서비스의 래퍼까지 기다린다 (T-2304)", () => {
  const WRAPPER = 40;
  const waitFor = (pid: number): string => `wait-stopped:${String(pid)}:${String(GATEWAY_STOP_TIMEOUT_MS)}`;
  const stopBoth = [`sigterm:${String(P)}`, waitFor(P), waitFor(WRAPPER)];

  it.each([
    ["restart", [...stopBoth, "service-start"]],
    ["stop", stopBoth],
    // 다시 등록은 서비스 전체를 스스로 내린다 — 기다리지 않는다.
    ["install", [`sigterm:${String(P)}`, waitFor(P), "install"]],
  ])("%s — 신호는 Gateway 에 한 번만 보내고, 기다리는 래퍼는 신호 전에 읽은 것이다", async (sub, expected) => {
    // 신호 뒤에는 매니저가 다른 pid 를 말한다.
    const h = harness({ installed: true, pid: P, servicePid: WRAPPER });
    const { stopProcess } = h.deps;
    const deps = {
      ...h.deps,
      stopProcess: () => {
        h.world.servicePid = 777;
        return stopProcess();
      },
    };
    expect(await handleGatewayCommand([sub], deps)).toBe(0);
    expect(h.calls.filter((call) => !call.startsWith("wait-up:"))).toEqual(expected);
  });

  it.each<[string, Partial<World>, Partial<GatewayCommandManager>]>([
    ["옛 정의 — 서비스의 주 프로세스가 Gateway 자신", { installed: true, servicePid: P }, {}],
    ["서비스가 돌고 있지 않다", { installed: true }, {}],
    ["등록되지 않았다", { installed: false, servicePid: WRAPPER }, {}],
    ["서비스 조회 실패", { installed: true, servicePid: WRAPPER }, { status: async () => ({ ok: false, error: "boom" }) }],
  ])("더 기다리지 않는다 — %s", async (_name, world, manager) => {
    const h = harness({ pid: P, ...world }, {}, manager);
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(h.calls).toEqual([`sigterm:${String(P)}`, waitFor(P)]);
  });

  it("래퍼가 한도 안에 끝나지 않아도 stuck 으로 알리지 않고 시작한다", async () => {
    const h = harness({ installed: true, pid: P, servicePid: WRAPPER });
    const deps = { ...h.deps, waitUntilStopped: async (pid: number, ms: number) => (await h.deps.waitUntilStopped(pid, ms)) && pid !== WRAPPER };
    expect(await handleGatewayCommand(["restart"], deps)).toBe(0);
    expect(h.calls).toContain("service-start");
    expect(h.err.join("")).toBe("");
  });
});

describe("gateway restart — 상태별 (4단계)", () => {
  it("T-120 running이면 내리고 다시 띄우며, 새 pid는 응답한 pid다", async () => {
    const { h, code, out } = await run("restart", { pid: P, nextPid: 1234 });
    expect(code).toBe(0);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`, "spawn"]);
    expect(out).toContain("(pid 1234)");
  });

  it("T-121 D3 응답 없는 Gateway는 restart로 풀린다", async () => {
    const { h, code, out } = await run("restart", { pid: P, silent: true, tick: (_c, w) => (w.silent = w.pid === P) });
    expect(code).toBe(0);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`, "spawn"]);
    expect(out).toContain("시작했습니다 (pid 200)");
  });

  it("T-122 버전이 다른 Gateway를 내리고 새로 띄우면 성공이다", async () => {
    const { h, code } = await run("restart", { pid: P, query: { kind: "incompatible" }, tick: (_c, w) => {
      if (w.pid !== P) w.query = okQuery([]);
    } });
    expect(code).toBe(0);
    expect(sideEffects(h.calls)).toEqual([`sigterm:${String(P)}`, "spawn"]);
  });

  it("T-123 남의 Gateway가 포트를 쓰고 있으면 띄우지 않고 거부한다", async () => {
    const { h, code, err } = await run("restart", { responderPid: R });
    expect(code).toBe(1);
    for (const element of FOREIGN_ELEMENTS) expect(err).toContain(element);
    expect(h.calls).toEqual([]);
  });

  it("T-124 Gateway가 아닌 프로그램이 포트를 쓰면 띄우지 않고 실패한다", async () => {
    const { h, code } = await run("restart", { portTaken: true });
    expect(code).toBe(1);
    expect(h.calls).toEqual([]);
  });

  it("T-125 꺼져 있으면 신호 없이 띄우기만 한다", async () => {
    const { h, code } = await run("restart", {});
    expect(code).toBe(0);
    expect(h.calls).toEqual(["spawn"]);
  });

  it("T-126 내린 뒤 새 Gateway가 답하지 않으면 부트 로그 경로와 함께 실패한다", async () => {
    const { code, out, err } = await run("restart", { pid: P, comesUp: false });
    expect(code).toBe(1);
    expect(out).toBe(`[sponge] Gateway 종료 (pid ${String(P)}).\n`);
    expect(err).toContain(BOOT_LOG);
  });
});

describe("기동 경로는 한 벌이다 (4단계 D8 · F3)", () => {
  it.each([
    ["세션·꺼짐", {}],
    ["상시·꺼짐", { installed: true }],
    ["세션·무응답", { comesUp: false }],
    ["이미 실행 중", { pid: P }],
    ["남의 Gateway", { responderPid: R }],
  ] as Array<[string, Partial<World>]>)("T-127 %s — chat과 gateway start가 같은 변경 호출을 같은 순서로 한다", async (_name, world) => {
    const { runChatFlow } = await import("../../../src/entrypoints/sponge/commands/chat.js");
    const viaStart = harness(world);
    await handleGatewayCommand(["start"], viaStart.deps);
    const viaChat = harness(world);
    await runChatFlow({ gateway: viaChat.deps, runCli: async () => 0, stderr: () => undefined });
    expect(viaChat.calls).toEqual(viaStart.calls);
  });
});

describe("해석할 수 없는 응답의 문구 (4단계 D10 · T-131 D6)", () => {
  it("T-142·T-143 status·start·chat 종료 문구가 모두 버전이 다르다고 하고 restart를 권한다", async () => {
    const { formatChatExitLine } = await import("../../../src/entrypoints/sponge/commands/gateway.js");
    const status = await run("status", { pid: P, query: { kind: "incompatible" } });
    const start = await run("start", { pid: P, query: { kind: "incompatible" } });
    for (const text of [status.out, start.err, formatChatExitLine(spongeText("ko").gateway, { kind: "incompatible" })]) {
      expect(text).toMatch(/버전이 (다른|달라)/);
      expect(text).toContain("sponge gateway restart");
      expect(text).not.toContain("이전 버전");
    }
  });
});

describe("부트 로그를 남기지 못한 기동 (D11-9)", () => {
  it("기동은 성공이고 stderr에 한 줄로 알린다", async () => {
    const h = harness();
    const original = h.deps.spawnDetached;
    const deps = {
      ...h.deps,
      spawnDetached: () => ({ ...(original() as { hasExited(): boolean; kill(): void }), bootLog: { unavailable: "EACCES: permission denied" } }),
    };
    expect(await handleGatewayCommand(["start"], deps)).toBe(0);
    expect(h.out.join("")).toContain("시작했습니다 (pid 200)");
    expect(h.err.join("")).toBe("[sponge] 부트 로그를 남기지 못했습니다 (EACCES: permission denied) — Gateway는 정상적으로 시작됩니다.\n");
  });
});

describe("T-1596 gateway install — 기동 안내", () => {
  const NOTICE = "설정 파일을 읽지 못해 무시했습니다 (/c: JSON 문법 오류)";
  const CORRUPT = `[sponge] ⚠ ${NOTICE}\n`;
  const SERVICE_LOG = "/home/u/.sponge/logs/daemon.log";

  /** install 한 번 — `log` 에는 stdout·stderr 가 시간순으로 쌓인다. */
  async function install(
    world: Partial<World> = {},
    overrides: Partial<GatewayCommandDeps> = {},
    manager: Partial<GatewayCommandManager> = {},
  ) {
    const h = harness(world, overrides, manager);
    const log: string[] = [];
    const code = await handleGatewayCommand(["install"], {
      ...h.deps,
      stdout: (text) => {
        log.push(`out:${text}`);
        h.deps.stdout(text);
      },
      stderr: (text) => {
        log.push(`err:${text}`);
        h.deps.stderr(text);
      },
    });
    return { code, log, out: h.out.join(""), err: h.err.join(""), calls: h.calls };
  }

  /** 같은 세계를 설정 파손 없이 / 파손된 채로 한 번씩. */
  async function pair(...args: Parameters<typeof install>) {
    const [world = {}, overrides, manager] = args;
    return {
      healthy: await install(world, overrides, manager),
      corrupt: await install({ ...world, corruptConfigNotice: NOTICE }, overrides, manager),
    };
  }

  it("T-1596 I1 성공해도 설정 파손 줄이 성공 안내보다 먼저 나온다", async () => {
    const { healthy, corrupt } = await pair();
    expect(corrupt.code).toBe(0);
    expect(corrupt.err).toBe(CORRUPT);
    expect(corrupt.out).toBe(healthy.out);
    expect(corrupt.calls).toEqual(healthy.calls);
    expect(corrupt.log[0]).toBe(`err:${CORRUPT}`);
    expect(corrupt.log[1]).toContain("상시 모드입니다");
  });

  it("T-1596 I2 응답이 없으면 설정 파손 줄 → 등록 줄 → 응답 없음 안내", async () => {
    const { healthy, corrupt } = await pair({ comesUp: false });
    expect(corrupt.code).toBe(1);
    expect(corrupt.log.slice(0, 2)).toEqual([`err:${CORRUPT}`, `out:[sponge] Gateway 서비스를 등록했습니다: ${DEFINITION}\n`]);
    expect(corrupt.log[2]).toContain("응답하지 않았습니다");
    expect(corrupt.err).toBe(CORRUPT + healthy.err);
    expect(corrupt.out).toBe(healthy.out);
  });

  it("T-1596 I3 보호 폴더 안내는 파손 줄이 있어도 그대로 붙는다", async () => {
    const { healthy, corrupt } = await pair({ comesUp: false }, PROTECTED);
    expect(healthy.err).toContain("macOS 보호 폴더");
    expect(corrupt.err).toBe(CORRUPT + healthy.err);
  });

  it("T-1596 I4 서비스 등록 실패에도 파손 줄이 먼저 나온다", async () => {
    const { healthy, corrupt } = await pair({}, {}, failManager("install"));
    expect(corrupt.code).toBe(1);
    expect(corrupt.err).toBe(CORRUPT + healthy.err);
    expect(corrupt.err.split("설치 실패: boom")).toHaveLength(2);
  });

  it("T-1596 I5 이전 Gateway 가 안 내려가 등록하지 않았으면 파손 줄이 없다", async () => {
    const { healthy, corrupt } = await pair({ pid: 99, diesOnStop: false });
    expect(corrupt.code).toBe(1);
    expect(corrupt).toEqual(healthy);
  });

  it.each([
    ["플랫폼", { platform: "win32" as const }, {}],
    [
      "매니저",
      {},
      { install: async () => ({ ok: true as const, value: { status: "unsupported" as const, platform: "win32" as const } }) },
    ],
  ])("T-1596 I6 지원하지 않는 %s이면 파손 줄이 없다", async (_name, overrides, manager) => {
    const { healthy, corrupt } = await pair({}, overrides, manager);
    expect(corrupt).toEqual(healthy);
    expect(corrupt.err).not.toContain("⚠");
  });

  it.each([
    ["성공", {}],
    ["무응답", { comesUp: false }],
  ])("T-1596 I7 install(%s)은 부트 로그를 열지 않아 그 안내가 없고 서비스 로그 경로를 알린다", async (_name, world) => {
    const result = await install(world, {
      spawnDetached: () => ({ hasExited: () => false, kill: () => undefined, bootLog: { unavailable: "EACCES" } }),
    });
    expect(result.out + result.err).not.toContain("부트 로그를 남기지 못했습니다");
    expect(result.out + result.err).toContain(SERVICE_LOG);
    expect(result.calls).not.toContain("spawn");
  });
});

describe("gateway status — 상태판 notices (T-1824)", () => {
  const NOTICES = [
    { id: "projectRegistry", text: "  ⚠ 상태판 줄 하나" },
    { id: "sessionStore", text: "  ⚠ 상태판 줄 둘" },
  ];
  const full = (notices?: { id: string; text: string }[]): GatewayStatusQuery => ({
    kind: "ok",
    status: {
      uptime: 5,
      activeSessions: 0,
      pid: 99,
      keepAlive: [],
      logWriteErrors: 4,
      projectRegistryUnreadable: true,
      transcriptWriteErrors: 1,
      sessionStoreWriteErrors: 2,
      profileStoreWriteErrors: 3,
      channels: { telegram: { polling: "failed", restarts: 3 } },
      ...(notices !== undefined ? { notices } : {}),
    },
  });
  const legacy: Pick<GatewayStatusPayload, "transcriptWriteErrors" | "sessionStoreWriteErrors" | "profileStoreWriteErrors"> = {
    transcriptWriteErrors: 1,
    sessionStoreWriteErrors: 2,
    profileStoreWriteErrors: 3,
  };
  const warnings = (out: string[]): string[] => out.join("").split("\n").filter((line) => line.trimStart().startsWith("⚠"));

  it("SN-L1 notices 가 오면 그 줄만 보이고 옛 건강 칸의 줄은 내지 않는다 (중복 없음)", async () => {
    const h = harness({ pid: 99, query: full(NOTICES) }, { env: { SPONGE_DATA_DIR: "/tmp/x" } });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    const out = h.out.join("");
    expect(out.split("상태판 줄 하나")).toHaveLength(2);
    expect(out.split("상태판 줄 둘")).toHaveLength(2);
    expect(out).not.toContain(spongeText("ko").gateway.status.logWriteErrors(4, LOG));
    expect(out).not.toContain("projects.json");
    for (const line of formatStoreWriteErrorWarnings(spongeText("ko").gateway, legacy, LOG)) {
      expect(out).not.toContain(line);
    }
  });

  it("SN-L2 notices 가 없으면(옛 Gateway) 옛 칸을 지금처럼 읽는다", async () => {
    const h = harness({ pid: 99, query: full() }, { env: { SPONGE_DATA_DIR: "/tmp/x" } });
    await handleGatewayCommand(["status"], h.deps);
    const out = h.out.join("");
    expect(out).toContain(spongeText("ko").gateway.status.logWriteErrors(4, LOG));
    expect(out).toContain("/tmp/x/state/projects.json");
    for (const line of formatStoreWriteErrorWarnings(spongeText("ko").gateway, legacy, LOG)) expect(out).toContain(line);
    expect(out).not.toContain("상태판 줄");
  });

  it("SN-L3 notices 가 있어도 채널 polling 경고는 그대로 나오고 상태판 줄보다 앞이다", async () => {
    const h = harness({ pid: 99, query: full(NOTICES) });
    await handleGatewayCommand(["status"], h.deps);
    const lines = warnings(h.out);
    const polling = lines.findIndex((line) => line.includes("telegram"));
    const first = lines.findIndex((line) => line.includes("상태판 줄 하나"));
    expect(polling).toBeGreaterThanOrEqual(0);
    expect(first).toBeGreaterThan(polling);
  });
});


describe("gateway status — 상태 표정 (T-2098)", () => {
  const colorScreen = (depth: number, columns?: number) => ({
    getColorDepth: () => depth,
    ...(columns !== undefined ? { columns } : {}),
  });

  async function status(
    world: Partial<World>,
    screen: GatewayCommandDeps["screen"],
    overrides: Partial<GatewayCommandDeps> = {},
  ): Promise<{ code: number; out: string }> {
    const h = harness(world, { screen, ...overrides });
    const code = await handleGatewayCommand(["status"], h.deps);
    return { code, out: h.out.join("") };
  }

  const NAME = "\u001b[1;33m🧽 sponge gateway\u001b[0m";

  /** 얼굴 네 줄과 그 옆 글, 빈 줄, 아래 줄들. 옆 글이 없는 줄은 얼굴만이다(뒤에 빈칸 없음). */
  const drawnAs = (face: keyof typeof SMALL_SCREENS, depth: number, beside: string[], below: string[]): string => {
    const rows = ansiRows(smallCharacter(SMALL_SCREENS[face]), depth).map((row, i) => (beside[i] === undefined ? ` ${row}` : ` ${row}  ${beside[i]}`));
    return `${[...rows, "", ...below].join("\n")}\n`;
  };

  const running = { pid: 99, query: okQuery([{ kind: "cron", jobs: 2 }]) };

  it("L1 실행 중 — 이름·상태·상주 사유·끄는 방법이 얼굴 옆에 있고 아래에 되풀이하지 않는다", async () => {
    const { code, out } = await status(running, colorScreen(24, 100));
    expect(code).toBe(0);
    expect(out).toBe(
      drawnAs("idle", 24, [NAME, "실행 중 (pid 99) · 세션 모드", "상주 사유: 예약 2건", "끄려면: sponge gateway stop"], [`  로그: ${LOG}`]),
    );
  });

  it.each([
    ["세션 모드", {}, "sleeping", [`  로그: ${LOG}`]],
    [
      "상시 모드",
      { installed: true },
      "off",
      [`  서비스 정의: ${DEFINITION}`, `  부트 로그: ${path.join("/home/u", ".sponge", "logs", "daemon.log")}`, `  로그: ${LOG}`],
    ],
  ] as Array<[string, Partial<World>, keyof typeof SMALL_SCREENS, string[]]>)(
    "L2 %s 꺼짐 — 옆은 이름·상태·켜는 방법 세 줄",
    async (mode, world, face, below) => {
      const { out } = await status(world, colorScreen(24, 100));
      expect(out).toBe(drawnAs(face, 24, [NAME, `실행 중 아님 · ${mode}`, "시작: sponge chat 또는 sponge gateway start"], below));
    },
  );

  it("L3·L4 상시 모드의 경고·정의·로그 줄은 얼굴 아래에 평문과 같은 글자·순서다", async () => {
    const world: Partial<World> = {
      installed: true,
      pid: 99,
      query: {
        kind: "ok",
        status: { uptime: 5, activeSessions: 0, pid: 99, keepAlive: [{ kind: "service" }], notices: [{ id: "a", text: "  ⚠ 알림" }] },
      },
    };
    const plain = (await status(world, {})).out.trimEnd().split("\n");
    const { out } = await status(world, colorScreen(24, 100));
    // 평문의 머리 줄·상주 사유·끄는 방법만 옆으로 갔고, 나머지는 그대로다.
    const below = plain.slice(2, -1);
    expect(out).toBe(
      drawnAs("idle", 24, [NAME, "실행 중 (pid 99) · 상시 모드", "상주 사유: 상시 모드 (OS 서비스)", "끄려면: sponge gateway stop"], below),
    );
  });

  it("L6 en — 옆 상태 줄에 머리 접두가 없다", async () => {
    const { out } = await status({}, colorScreen(24, 100), { text: spongeText("en") });
    expect(out).toBe(
      drawnAs("sleeping", 24, [NAME, "not running · session mode", "To start it: sponge chat or sponge gateway start"], [`  Log: ${LOG}`]),
    );
  });

  it("W5 폭을 넘는 상주 사유는 들여쓰기째 아래의 원래 자리에 남고, 옆은 당겨 채운다", async () => {
    const world = { pid: 99, query: okQuery([{ kind: "service" }, { kind: "telegram" }, { kind: "cron", jobs: 123456 }]) };
    const reasonLine = (await status(world, {})).out.split("\n")[1]!;
    expect(stringWidth(reasonLine.trimStart())).toBeGreaterThan(72 - 13);
    const { out } = await status(world, colorScreen(24, 72));
    expect(out).toBe(drawnAs("idle", 24, [NAME, "실행 중 (pid 99) · 세션 모드", "끄려면: sponge gateway stop"], [reasonLine, `  로그: ${LOG}`]));
  });

  it.each([
    ["incompatible", { pid: 99, query: { kind: "incompatible" } }],
    ["unresponsive", { pid: 99, silent: true }],
    ["foreign", { responderPid: 55 }],
    ["pid 파일의 프로세스가 아닌 쪽이 답함", { pid: 99, responderPid: 55 }],
    ["port-taken", { portTaken: true }],
  ] as Array<[string, Partial<World>]>)("%s 은 표정이 없다", async (_name, world) => {
    const plain = await status(world, {});
    expect((await status(world, colorScreen(24, 100))).out).toBe(plain.out);
  });

  it("pid 파일을 읽을 수 없으면 표정이 없다", async () => {
    const readProcess = (): never => {
      throw new GatewayPidFileUnreadableError("/home/u/.sponge/run/gateway.pid", "EPERM");
    };
    const drawn = await status({}, colorScreen(24, 100), { readProcess });
    expect(drawn.code).toBe(1);
    expect(drawn.out).not.toContain("\u001b");
  });

  it.each([
    ["파이프", {}],
    ["색 깊이 모름", { columns: 100 }],
    ["16색", colorScreen(4, 100)],
    ["71칸", colorScreen(24, 71)],
    ["폭 모름", colorScreen(24)],
  ] as Array<[string, GatewayCommandDeps["screen"]]>)("%s 터미널은 지금 출력 그대로다", async (_name, screen) => {
    for (const world of [{}, { pid: 99 }]) {
      const { out } = await status(world, screen);
      expect(out).not.toContain("\u001b");
      expect(out).toBe((await status(world, {})).out);
    }
  });

  it("72칸·256색이면 256색 그림이다", async () => {
    const { out } = await status({}, colorScreen(8, 72));
    expect(out).toBe(drawnAs("sleeping", 8, [NAME, "실행 중 아님 · 세션 모드", "시작: sponge chat 또는 sponge gateway start"], [`  로그: ${LOG}`]));
    expect(out).not.toContain(";2;");
  });

  it.each(["start", "stop", "restart"])("%s 에는 표정이 없다", async (sub) => {
    const h = harness({ pid: 99 }, { screen: colorScreen(24, 100) });
    await handleGatewayCommand([sub], h.deps);
    expect(h.out.join("")).not.toContain("\u001b");
  });
});

describe("gateway status — 얼굴 없는 출력의 글자 (T-2170)", () => {
  const notices: GatewayStatusQuery = {
    kind: "ok",
    status: {
      uptime: 5,
      activeSessions: 0,
      pid: 99,
      keepAlive: [{ kind: "service" }],
      notices: [
        { id: "a", text: "  ⚠ 첫째 알림" },
        { id: "b", text: "  ⚠ 둘째 알림" },
      ],
    },
  };

  it.each([
    ["상시 모드 실행 중", { installed: true, pid: 99, query: notices }],
    ["상시 모드 꺼짐", { installed: true }],
  ] as Array<[string, Partial<World>]>)("N1 %s", async (_name, world) => {
    const h = harness(world);
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(0);
    expect(h.out.join("")).toMatchSnapshot();
  });
});
