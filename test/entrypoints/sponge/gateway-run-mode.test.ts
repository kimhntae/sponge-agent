/**
 * T-1890 — 실행 모드 판정은 **이 데이터 폴더·포트를 섬기는** 서비스 정의만 상시로 읽는다.
 *
 * 서비스 정의 경로는 계정에 하나(라벨 고정)라, 다른 데이터 폴더(`SPONGE_DATA_DIR`)·포트로 띄운 명령이 남의 정의를 보고
 * 상시 모드로 판정하면 남의 서비스를 깨우고 자기 포트에서 기다리다 "Gateway 시작에 실패했습니다"로 끝난다(12-06 재현).
 * 여기는 판정(`resolveRunMode`)과 그것을 쓰는 다섯 자리(chat·ensure·status·stop·setup)를 가짜 세계로,
 * 실제 서비스 매니저 조립(`createGatewayManager`)은 임시 홈 + 기록만 하는 명령 실행자로 본다 — 실제 `launchctl` 은 부르지 않는다.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createGatewayManager,
  handleGatewayCommand,
  resolveRunMode,
  type GatewayCommandManager,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { runChatFlow } from "../../../src/entrypoints/sponge/commands/chat.js";
import { probeSetupEnvironment } from "../../../src/entrypoints/sponge/commands/setup-gateway.js";
import { renderLaunchdPlist, type DaemonSpec } from "../../../src/core/daemon/service-definition.js";
import { launchdPlistPath, type DefinitionRead, type RunCommand } from "../../../src/platform/daemon/service-manager.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { DEFINITION, harness, sideEffects, type World } from "./gateway-world.js";

const HOME = "/home/u";
const KO = spongeText("ko").gateway;

/** 정의 env 로 만든 spec — 판정이 보는 것은 env(SPONGE_DATA_DIR·PORT)다. */
function spec(env: Record<string, string>, workingDir = path.join(HOME, ".sponge")): DaemonSpec {
  return {
    label: "com.sponge.gateway",
    nodePath: "/node",
    entryPath: "/sponge/bin/sponge.js",
    workingDir,
    env: { PATH: "/usr/bin", ...env },
    logPath: path.join(workingDir, "logs", "daemon.log"),
  };
}

const read = (env: Record<string, string>): DefinitionRead => ({ state: "read", spec: spec(env), definitionPath: DEFINITION });

/** 정의가 설치된 세계 + `definition()` 이 주어진 값을 돌려주는 매니저. */
function world(cliEnv: Record<string, string>, definition: DefinitionRead | undefined, initial: Partial<World> = {}) {
  const manager: Partial<GatewayCommandManager> = definition !== undefined ? { definition: () => definition } : {};
  return harness({ installed: true, ...initial }, { env: { PATH: "/p", HOME, ...cliEnv }, homeDir: HOME }, manager);
}

async function modeOf(cliEnv: Record<string, string>, definition: DefinitionRead | undefined) {
  return resolveRunMode(world(cliEnv, definition).deps);
}

describe("resolveRunMode — 이 폴더·포트의 정의는 상시 (C5~C9)", () => {
  it("C5 데이터 폴더 표기가 달라도(./·끝 슬래시) 같은 폴더면 service", async () => {
    const mode = await modeOf({ SPONGE_DATA_DIR: "/x/a" }, read({ SPONGE_DATA_DIR: "/x/./a/" }));
    expect(mode).toEqual({ mode: "service", definitionPath: DEFINITION });
  });

  it("C6 같은 폴더·같은 포트를 둘 다 명시하면 service", async () => {
    const env = { SPONGE_DATA_DIR: "/data/a", PORT: "3941" };
    expect(await modeOf(env, read(env))).toEqual({ mode: "service", definitionPath: DEFINITION });
  });

  it("C7 CLI·정의 모두 기본 폴더·기본 포트면 service", async () => {
    expect(await modeOf({}, read({}))).toEqual({ mode: "service", definitionPath: DEFINITION });
  });

  it("C8 한쪽만 명시했지만 값이 기본과 같으면 service", async () => {
    expect((await modeOf({ PORT: "3000", SPONGE_DATA_DIR: path.join(HOME, ".sponge") }, read({}))).mode).toBe("service");
    expect((await modeOf({}, read({ PORT: "3000", SPONGE_DATA_DIR: path.join(HOME, ".sponge") }))).mode).toBe("service");
  });

  it("C9 폴더만 명시하고 포트는 기본이면 service", async () => {
    expect((await modeOf({ SPONGE_DATA_DIR: "/data/a" }, read({ SPONGE_DATA_DIR: "/data/a" }))).mode).toBe("service");
  });
});

describe("resolveRunMode — 남의 폴더·포트의 정의는 세션 (C10~C12)", () => {
  it("C10 다른 데이터 폴더·같은 포트 — session, 정의 경로 없음", async () => {
    expect(await modeOf({ SPONGE_DATA_DIR: "/data/a" }, read({ SPONGE_DATA_DIR: "/data/b" }))).toEqual({ mode: "session" });
  });

  it("C11 같은 데이터 폴더·다른 포트 — session, 정의 경로 없음", async () => {
    const mode = await modeOf({ SPONGE_DATA_DIR: "/data/a", PORT: "3941" }, read({ SPONGE_DATA_DIR: "/data/a", PORT: "3917" }));
    expect(mode).toEqual({ mode: "session" });
  });

  it("C12 둘 다 다름(12-06 재현 모양) — session, 서비스 명령을 하나도 부르지 않는다", async () => {
    const h = world(
      { SPONGE_DATA_DIR: "/Users/u/sponge-t1890-1", PORT: "3941" },
      read({ SPONGE_DATA_DIR: "/Users/u/sponge-itest-daemon", PORT: "3917" }),
    );
    expect(await resolveRunMode(h.deps)).toEqual({ mode: "session" });
    expect(sideEffects(h.calls)).toEqual([]);
  });
});

describe("resolveRunMode — 모를 때·없을 때 (C18·C19)", () => {
  it("C18 정의를 읽지 못하면(unreadable) 지금처럼 service", async () => {
    expect(await modeOf({ SPONGE_DATA_DIR: "/data/a" }, { state: "unreadable" })).toEqual({ mode: "service", definitionPath: DEFINITION });
  });

  it("C18 매니저가 정의 읽기를 갖지 않아도 service(읽기 실패와 같게)", async () => {
    expect((await modeOf({ SPONGE_DATA_DIR: "/data/a" }, undefined)).mode).toBe("service");
  });

  it("C19 정의 파일이 없으면 session — 정의 내용과 무관", async () => {
    const h = harness({ installed: false }, { env: { PATH: "/p" }, homeDir: HOME }, { definition: () => read({}) });
    expect(await resolveRunMode(h.deps)).toEqual({ mode: "session" });
  });
});

const FOREIGN = read({ SPONGE_DATA_DIR: "/Users/u/sponge-itest-daemon", PORT: "3917" });
const HERE = { SPONGE_DATA_DIR: "/Users/u/sponge-t1890-1", PORT: "3941" };

describe("판정을 쓰는 다섯 자리 — 남의 정의가 있으면 세션으로 동작한다 (C16·C17)", () => {
  it("C17 ensure(`gateway start`) — 서비스 시작 없이 세션 Gateway 를 직접 띄운다", async () => {
    const h = world(HERE, FOREIGN);
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(0);
    expect(h.calls).not.toContain("service-start");
    expect(h.calls).toContain("spawn");
    expect(h.err.join("")).not.toContain("Gateway 시작에 실패했습니다");
  });

  it("C17 chat — 세션으로 띄우고 접속 줄이 세션 모드다", async () => {
    const h = world(HERE, FOREIGN);
    const err: string[] = [];
    const code = await runChatFlow({ gateway: h.deps, runCli: async () => 0, stderr: (t) => err.push(t) });
    expect(code).toBe(0);
    expect(h.calls).not.toContain("service-start");
    expect(h.calls).toContain("spawn");
    expect(err.join("")).not.toContain("Gateway 시작에 실패했습니다");
    expect(err.join("")).not.toContain("install --force"); // T-1911 chat 은 알리지 않는다
  });

  it("C17 status — 세션 모드로 말하고 정의·부트 로그 줄이 없다", async () => {
    const h = world(HERE, FOREIGN, { pid: undefined });
    await handleGatewayCommand(["status"], h.deps);
    const out = h.out.join("");
    expect(out).toContain(KO.runMode.session);
    expect(out).not.toContain(KO.status.definition(DEFINITION));
  });

  it("C16 남의 정의가 낡아도 status 에 낡음 줄이 없고, 이 폴더 정의가 낡으면 있다", async () => {
    const foreign = harness(
      { installed: true, pid: undefined },
      { env: { PATH: "/p", HOME, ...HERE }, homeDir: HOME },
      { definition: () => FOREIGN, definitionFreshness: () => "stale" },
    );
    await handleGatewayCommand(["status"], foreign.deps);
    expect(foreign.out.join("")).not.toContain(KO.status.definitionStale(DEFINITION));
    const own = harness(
      { installed: true, pid: undefined },
      { env: { PATH: "/p", HOME, ...HERE }, homeDir: HOME },
      { definition: () => read(HERE), definitionFreshness: () => "stale" },
    );
    await handleGatewayCommand(["status"], own.deps);
    expect(own.out.join("")).toContain(KO.status.definitionStale(DEFINITION));
  });

  it("T-1911 status — 다른 폴더의 정의가 등록돼 있으면 그 폴더·정의 경로·install --force 를 한 줄로 알린다(ko·en)", async () => {
    for (const locale of ["ko", "en"] as const) {
      const h = world(HERE, FOREIGN, { pid: undefined });
      const d = { ...h.deps, text: { ...h.deps.text, gateway: spongeText(locale).gateway } };
      await handleGatewayCommand(["status"], d);
      const lines = h.out.join("").split("\n").filter((l) => l.includes("install --force"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(DEFINITION);
      expect(lines[0]).toContain(path.resolve(FOREIGN.state === "read" ? (FOREIGN.spec.env.SPONGE_DATA_DIR ?? "") : ""));
    }
  });

  it("T-1911 status — 이 폴더 정의·정의 없음·읽지 못한 정의에는 그 줄이 없다", async () => {
    const own = world(HERE, read(HERE), { pid: undefined });
    await handleGatewayCommand(["status"], own.deps);
    const none = world(HERE, undefined, { installed: false, pid: undefined });
    await handleGatewayCommand(["status"], none.deps);
    const bad = world(HERE, { state: "unreadable" }, { pid: undefined });
    await handleGatewayCommand(["status"], bad.deps);
    for (const h of [own, none, bad]) expect(h.out.join("")).not.toContain("install --force");
  });

  it("T-2304 stop — 남의 서비스가 돌고 있어도 그 프로세스를 기다리지 않는다", async () => {
    const h = world(HERE, FOREIGN, { pid: 41, servicePid: 40 });
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(h.calls.filter((call) => call.startsWith("wait-stopped:")).map((call) => call.split(":")[1])).toEqual(["41"]);
  });

  it("C17 stop — 떠 있는 Gateway 가 없을 때 서비스의 대기 기동을 내리지 않는다", async () => {
    let pendingCalls = 0;
    const h = harness(
      { installed: true, pid: undefined },
      { env: { PATH: "/p", HOME, ...HERE }, homeDir: HOME },
      {
        definition: () => FOREIGN,
        stopPending: async () => {
          pendingCalls += 1;
          return { ok: true, value: { status: "unloaded", definitionPath: DEFINITION } };
        },
      },
    );
    expect(await handleGatewayCommand(["stop"], h.deps)).toBe(0);
    expect(pendingCalls).toBe(0);
    expect(h.out.join("")).not.toContain(KO.stop.servicePendingStopped.join("\n"));
  });

  it("C17 setup 관찰 — 이 폴더에 서비스가 설치된 것으로 보이지 않는다", async () => {
    const h = world(HERE, FOREIGN);
    expect((await probeSetupEnvironment(h.deps)).installed).toBe(false);
  });
});

describe("실제 서비스 매니저 조립 — 임시 홈의 정의 파일 (C12·C14)", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** 임시 홈에 `env` 를 섬기는 plist 를 쓰고, 명령을 기록만 하는 실행자로 매니저를 조립한다. */
  function realManager(definitionEnv: Record<string, string>): { home: string; manager: GatewayCommandManager; commands: string[] } {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-run-mode-"));
    homes.push(home);
    const plist = launchdPlistPath(home);
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, renderLaunchdPlist(spec(definitionEnv, path.join(home, "data"))));
    const commands: string[] = [];
    const runCommand: RunCommand = async (cmd, args) => {
      commands.push([cmd, ...args].join(" "));
      // Not loaded: a start goes through `bootstrap`.
      return args[0] === "print" ? { code: 113, stdout: "", stderr: "Could not find service" } : { code: 0, stdout: "", stderr: "" };
    };
    const manager = createGatewayManager({ platform: "darwin", homeDir: home, uid: 501, runCommand }, { warn: () => undefined });
    return { home, manager, commands };
  }

  it("C12 남의 폴더·포트 정의 — `gateway start` 가 launchctl 로 시작·내리기를 하지 않고 세션으로 띄운다", async () => {
    const { home, manager, commands } = realManager({ SPONGE_DATA_DIR: "/Users/u/sponge-itest-daemon", PORT: "3917" });
    const h = harness({}, { env: { PATH: "/p", HOME: home, ...HERE }, homeDir: home, platform: "darwin" }, manager);
    expect(await handleGatewayCommand(["start"], h.deps)).toBe(0);
    expect(commands.filter((c) => /kickstart|bootstrap|bootout/.test(c))).toEqual([]);
    expect(h.calls).toContain("spawn");
  });

  it("C14 이 폴더·포트 정의 — 상시 경로(launchctl 시작)를 타고 세션 Gateway 를 띄우지 않는다", async () => {
    const { home, manager, commands } = realManager(HERE);
    const h = harness({}, { env: { PATH: "/p", HOME: home, ...HERE }, homeDir: home, platform: "darwin" }, manager);
    await handleGatewayCommand(["start"], h.deps);
    expect(commands.some((c) => /launchctl (kickstart|bootstrap)/.test(c))).toBe(true);
    expect(h.calls).not.toContain("spawn");
  });
});
