/**
 * T-1949 — pid 파일을 읽을 수 없을 때(세션 셸의 커널 봉인: EPERM, 권한: EACCES) `sponge gateway status` 는
 * "확인할 수 없음" 두 줄과 종료 1 을 낸다. "실행 중 아님"으로 떨어지지 않고, 다른 오류는 삼키지 않는다.
 * T-1955 부터 `start`·`stop`·`restart`·`install` 도 같은 답을 낸다. 설계: run 20261208_t1949-gateway-status-sealed §3 D2·D3, 합격선 §5 S1~S6·C2.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { handleGatewayCommand, latestMtimeMs } from "../../../src/entrypoints/sponge/commands/gateway.js";
import { GatewayPidFileUnreadableError } from "../../../src/platform/gateway/pid-file.js";
import { runChatFlow, type ChatFlowDeps } from "../../../src/entrypoints/sponge/commands/chat.js";
import { GATEWAY_UNOBSERVABLE, createProjectViaGateway, runProjectNew, type ProjectNewDeps } from "../../../src/entrypoints/sponge/commands/project.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { harness, okQuery } from "./gateway-world.js";

const PID_PATH = "/home/u/.sponge/run/gateway.pid";

function refusing(error: unknown) {
  return () => {
    throw error;
  };
}

describe("T-1949 gateway status — pid 파일을 읽을 수 없음", () => {
  it("S1 EPERM 이면 '확인할 수 없음' 두 줄만, 종료 1 — 실행 중 아님·상주 사유·로그 줄 없음", async () => {
    const h = harness({ pid: 99, query: okQuery([]) }, { readProcess: refusing(new GatewayPidFileUnreadableError(PID_PATH, "EPERM")) });
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(1);
    const text = spongeText("ko").gateway.status;
    expect(h.out.join("")).toBe(`${text.unobservable(PID_PATH, "EPERM")}\n${text.unobservableHint}\n`);
    expect(h.out.join("")).not.toContain("실행 중");
    expect(h.out.join("")).not.toContain("상주 사유");
    expect(h.err.join("")).toBe("");
  });

  it("S2 EACCES·en 로캘이면 영어 두 줄에 코드와 경로", async () => {
    const h = harness(
      { pid: 99 },
      { readProcess: refusing(new GatewayPidFileUnreadableError(PID_PATH, "EACCES")), text: spongeText("en") },
    );
    expect(await handleGatewayCommand(["status"], h.deps)).toBe(1);
    const lines = h.out.join("").split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(PID_PATH);
    expect(lines[0]).toContain("EACCES");
    expect(h.out.join("")).not.toMatch(/[가-힣]/);
  });

  it("S3 이름 없는 EPERM 오류는 삼키지 않고 같은 객체로 던진다", async () => {
    const bare = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    const h = harness({ pid: 99 }, { readProcess: refusing(bare) });
    await expect(handleGatewayCommand(["status"], h.deps)).rejects.toBe(bare);
    expect(h.out.join("")).not.toContain(spongeText("ko").gateway.status.unobservableHint);
  });

  it("S4 일반 오류는 같은 객체로 던진다", async () => {
    const boom = new Error("boom");
    const h = harness({ pid: 99 }, { readProcess: refusing(boom) });
    await expect(handleGatewayCommand(["status"], h.deps)).rejects.toBe(boom);
  });

  it("S5 꺼짐·켜짐 출력은 그대로 — 종료 0, 확인할 수 없음 줄 없음", async () => {
    const hint = spongeText("ko").gateway.status.unobservableHint;
    const off = harness();
    expect(await handleGatewayCommand(["status"], off.deps)).toBe(0);
    expect(off.out.join("")).toContain("실행 중 아님");
    expect(off.out.join("")).not.toContain(hint);

    const on = harness({ pid: 99, query: okQuery([]) });
    expect(await handleGatewayCommand(["status"], on.deps)).toBe(0);
    expect(on.out.join("")).toContain("pid 99");
    expect(on.out.join("")).not.toContain(hint);
  });
});

describe("T-1955 pid 파일을 쓰는 다른 하위 명령도 같은 답을 낸다", () => {
  const SUBCOMMANDS = ["start", "stop", "restart", "install"] as const;
  const CHANGES = /^(spawn|service-start|install|uninstall|sigterm)/;

  function refused(code: "EPERM" | "EACCES", installed: boolean, locale: "ko" | "en") {
    const error = new GatewayPidFileUnreadableError(PID_PATH, code);
    return harness(
      { pid: 99, installed },
      { readProcess: refusing(error), stopProcess: refusing(error), text: spongeText(locale) },
    );
  }

  const twoLines = (locale: "ko" | "en", code: string): string => {
    const text = spongeText(locale).gateway.status;
    return `${text.unobservable(PID_PATH, code)}\n${text.unobservableHint}\n`;
  };

  it.each([
    ["start", false],
    ["start", true],
    ["stop", false],
    ["stop", true],
    ["restart", false],
    ["restart", true],
    ["install", false],
  ] as const)("G1 %s (상시=%s) 는 두 줄과 종료 1 — 띄우거나 멈추거나 등록하지 않는다", async (sub, installed) => {
    const h = refused("EPERM", installed, "ko");
    expect(await handleGatewayCommand([sub], h.deps)).toBe(1);
    expect(h.out.join("")).toBe(twoLines("ko", "EPERM"));
    expect(h.err.join("")).toBe("");
    expect(h.calls.filter((call) => CHANGES.test(call))).toEqual([]);
  });

  it.each(SUBCOMMANDS)("G2 %s — EACCES·en 로캘이면 영어 두 줄", async (sub) => {
    const h = refused("EACCES", false, "en");
    expect(await handleGatewayCommand([sub], h.deps)).toBe(1);
    expect(h.out.join("")).toBe(twoLines("en", "EACCES"));
    expect(h.out.join("")).not.toMatch(/[가-힣]/);
  });

  it.skipIf(process.getuid?.() === 0)("G3 restart — pid 파일 stat 까지 거부돼도 이름 있는 거부의 답에 닿는다", async () => {
    const root = makeTempDir("sponge-t1955-");
    const locked = path.join(root, "run");
    fs.mkdirSync(locked);
    const pidPath = path.join(locked, "gateway.pid");
    fs.writeFileSync(pidPath, "12345");
    fs.chmodSync(locked, 0o000);
    try {
      const h = harness(
        {},
        {
          lastGatewayStartMs: () => latestMtimeMs([pidPath]),
          stopProcess: refusing(new GatewayPidFileUnreadableError(pidPath, "EACCES")),
        },
      );
      expect(await handleGatewayCommand(["restart"], h.deps)).toBe(1);
      const text = spongeText("ko").gateway.status;
      expect(h.out.join("")).toBe(`${text.unobservable(pidPath, "EACCES")}\n${text.unobservableHint}\n`);
    } finally {
      fs.chmodSync(locked, 0o700);
      cleanupDir(root);
    }
  });

  it.each(SUBCOMMANDS)("G4 %s — 이름 없는 EPERM·일반 오류는 같은 객체로 던진다", async (sub) => {
    for (const error of [Object.assign(new Error("EPERM"), { code: "EPERM" }), new Error("boom")]) {
      const h = harness({ pid: 99 }, { readProcess: refusing(error), stopProcess: refusing(error) });
      await expect(handleGatewayCommand([sub], h.deps)).rejects.toBe(error);
      expect(h.out.join("")).not.toContain(spongeText("ko").gateway.status.unobservableHint);
    }
  });
});

describe("T-1959 chat·project new 도 pid 파일 거부에 같은 안내", () => {
  const unobservable = (locale: "ko" | "en", code: string): string => {
    const text = spongeText(locale).gateway.status;
    return `${text.unobservable(PID_PATH, code)}\n${text.unobservableHint}\n`;
  };

  function sealed(error: unknown, locale: "ko" | "en" = "ko") {
    const gateway = harness({ pid: 99 }, { readProcess: refusing(error), stopProcess: refusing(error), text: spongeText(locale) });
    const err: string[] = [];
    const out: string[] = [];
    const submitted: string[] = [];
    let cliRuns = 0;
    const project: ProjectNewDeps = {
      gateway: gateway.deps,
      submitViaGateway: async (params) => {
        submitted.push(params.name);
        return params.name;
      },
      stdout: (text) => void out.push(text),
      stderr: (text) => void err.push(text),
    };
    const chat: ChatFlowDeps = {
      gateway: gateway.deps,
      runCli: async () => {
        cliRuns += 1;
        return 0;
      },
      stderr: (text) => void err.push(text),
    };
    return { gateway, project, chat, err: () => err.join(""), out: () => out.join(""), submitted, cliRuns: () => cliRuns };
  }

  it.each([
    ["ko", "EPERM"],
    ["en", "EACCES"],
  ] as const)("SR-11 project new (%s·%s) — stderr 는 두 줄 그대로, 종료 1, 스택 없음", async (locale, code) => {
    const h = sealed(new GatewayPidFileUnreadableError(PID_PATH, code), locale);
    expect(await runProjectNew(["new", "demo"], h.project)).toBe(1);
    expect(h.err()).toBe(unobservable(locale, code));
    expect(h.out()).toBe("");
    expect(h.err()).not.toMatch(/^\s+at /m);
    expect(h.submitted).toEqual([]);
  });

  it.each([
    ["ko", "EPERM"],
    ["en", "EACCES"],
  ] as const)("SR-12 chat (%s·%s) — stderr 는 두 줄 그대로, 종료 1, 대화 화면을 띄우지 않는다", async (locale, code) => {
    const h = sealed(new GatewayPidFileUnreadableError(PID_PATH, code), locale);
    expect(await runChatFlow(h.chat)).toBe(1);
    expect(h.err()).toBe(unobservable(locale, code));
    expect(h.err()).not.toMatch(/^\s+at /m);
    expect(h.cliRuns()).toBe(0);
    expect(h.gateway.calls.filter((call) => /^(spawn|service-start)/.test(call))).toEqual([]);
  });

  it("SR-13 이름 없는 EPERM·일반 오류는 chat·project 모두 같은 객체로 던진다", async () => {
    for (const error of [Object.assign(new Error("EPERM"), { code: "EPERM" }), new Error("boom")]) {
      const p = sealed(error);
      await expect(runProjectNew(["new", "demo"], p.project)).rejects.toBe(error);
      const c = sealed(error);
      await expect(runChatFlow(c.chat)).rejects.toBe(error);
      expect(p.err() + c.err()).not.toContain(spongeText("ko").gateway.status.unobservableHint);
    }
  });

  it("SR-14 첫 프로젝트 흐름이 부르는 createProjectViaGateway 는 안내를 한 번 쓰고 GATEWAY_UNOBSERVABLE (T-1968)", async () => {
    const h = sealed(new GatewayPidFileUnreadableError(PID_PATH, "EPERM"));
    expect(await createProjectViaGateway(h.project, { name: "demo" })).toBe(GATEWAY_UNOBSERVABLE);
    expect(h.err()).toBe(unobservable("ko", "EPERM"));
    expect(h.submitted).toEqual([]);
  });
});

describe("T-1949 status 문구 채움 (C2)", () => {
  it("C2 ko·en 모두 경로·코드가 들어가고 자리표시가 남지 않으며 안내 줄이 비어 있지 않다", () => {
    for (const locale of ["ko", "en"] as const) {
      const text = spongeText(locale).gateway.status;
      const line = text.unobservable(PID_PATH, "EPERM");
      expect(line).toContain(PID_PATH);
      expect(line).toContain("EPERM");
      expect(line).not.toContain("{{");
      expect(text.unobservableHint.trim()).not.toBe("");
    }
  });
});
