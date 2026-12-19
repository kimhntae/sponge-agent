/**
 * T-1892 — `gateway install`·`uninstall`·`sponge setup` 은 다른 데이터 폴더를 섬기는 서비스 정의를 바꾸지 않는다.
 *
 * 서비스 정의 경로는 계정에 하나(라벨 고정)라, 다른 `SPONGE_DATA_DIR` 로 실행한 install 이 남의 정의를 덮고 그 서비스를
 * 내렸고, uninstall 은 지웠다. 이제 정의 env 로 섬기는 폴더를 읽어 다르면 알리고 멈춘다(`--force` 일 때만 진행).
 * 같은 폴더·다른 포트는 이 폴더 서비스의 포트 갱신이라 지금처럼 덮는다(설계 D2).
 *
 * 실제 서비스 매니저(`createGatewayManager`)를 임시 홈 + 명령을 기록만 하는 실행자로 조립한다 — 실제
 * `launchctl`·`systemctl` 과 실사용 홈의 정의는 건드리지 않는다.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createGatewayManager,
  handleGatewayCommand,
  installService,
  uninstallService,
  type GatewayCommandDeps,
  type GatewayCommandManager,
} from "../../../src/entrypoints/sponge/commands/gateway.js";
import { applyRunMode } from "../../../src/entrypoints/sponge/commands/setup-gateway.js";
import { renderLaunchdPlist, renderSystemdUnit, type DaemonSpec } from "../../../src/core/daemon/service-definition.js";
import { launchdPlistPath, systemdUnitPath, type RunCommand } from "../../../src/platform/daemon/service-manager.js";
import { spongeText } from "../../../src/entrypoints/sponge/sponge-text.js";
import { harness, type World } from "./gateway-world.js";

const OTHER = "/Users/u/other-data";
const SERVICE_CHANGES = /launchctl (bootout|bootstrap|kickstart)|systemctl --user (daemon-reload|enable|disable|restart|start)/;

type Platform = "darwin" | "linux";

/** A Gateway answers on the port once the service is registered — the success path of `install` ends at exit 0. */
const UP = "up" as const;

function spec(env: Record<string, string>, home: string): DaemonSpec {
  const workingDir = path.join(home, "data");
  return {
    label: "com.sponge.gateway",
    nodePath: "/node",
    loaderPath: "/loader",
    entryPath: "/gateway.ts",
    workingDir,
    env: { PATH: "/usr/bin", ...env },
    logPath: path.join(workingDir, "logs", "daemon.log"),
  };
}

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly home: string;
  readonly here: string;
  readonly definitionPath: string;
  readonly manager: GatewayCommandManager;
  readonly commands: string[];
  readonly bytes: () => string | undefined;
}

/**
 * 임시 홈에 `definitionEnv` 를 섬기는 정의를 쓴다(undefined 면 정의 없음). `here` 는 이 명령의 데이터 폴더.
 * launchd 는 "로드됨"으로 답해 덮기·지우기가 `bootout` 을 부르게 한다.
 */
function fixture(platform: Platform, definitionEnv: Record<string, string> | undefined): Fixture {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-service-guard-"));
  homes.push(home);
  const definitionPath = platform === "darwin" ? launchdPlistPath(home) : systemdUnitPath(home);
  if (definitionEnv !== undefined) {
    fs.mkdirSync(path.dirname(definitionPath), { recursive: true });
    const s = spec(definitionEnv, home);
    fs.writeFileSync(definitionPath, platform === "darwin" ? renderLaunchdPlist(s) : renderSystemdUnit(s));
  }
  const commands: string[] = [];
  const runCommand: RunCommand = async (cmd, args) => {
    commands.push([cmd, ...args].join(" "));
    return { code: 0, stdout: "", stderr: "" };
  };
  const manager = createGatewayManager({ platform, homeDir: home, uid: 501, runCommand }, { warn: () => undefined });
  const bytes = (): string | undefined => (fs.existsSync(definitionPath) ? fs.readFileSync(definitionPath, "utf-8") : undefined);
  return { home, here: path.join(home, ".sponge"), definitionPath, manager, commands, bytes };
}

function cli(
  f: Fixture,
  platform: Platform,
  env: Record<string, string> = {},
  initial: Partial<World> | typeof UP = {},
  locale: "ko" | "en" = "ko",
) {
  // `UP`: the registered service answers at once, so `install` reaches its success lines.
  const answers: Partial<GatewayCommandDeps> =
    initial === UP
      ? {
          waitUntilUp: async () => true,
          queryStatus: async () => ({ kind: "ok", status: { uptime: 1, activeSessions: 0, pid: 777, keepAlive: [] } }),
        }
      : {};
  return harness(
    initial === UP ? {} : initial,
    { env: { PATH: "/p", HOME: f.home, ...env }, homeDir: f.home, platform, text: spongeText(locale), ...answers },
    f.manager,
  );
}


const serviceChanges = (f: Fixture): string[] => f.commands.filter((c) => SERVICE_CHANGES.test(c));

describe("SG-01 정의 읽기 결과에 정의 경로", () => {
  it.each(["darwin", "linux"] as const)("%s — definitionPath 가 그 플랫폼 정의 경로", (platform) => {
    const f = fixture(platform, { SPONGE_DATA_DIR: OTHER });
    const read = f.manager.definition?.();
    expect(read?.state).toBe("read");
    expect(read?.state === "read" ? read.definitionPath : undefined).toBe(
      platform === "darwin" ? launchdPlistPath(f.home) : systemdUnitPath(f.home),
    );
  });
});

describe("다른 데이터 폴더의 정의 — 바꾸지 않고 알린다 (SG-02~SG-10)", () => {
  it.each([
    ["SG-02 같은 포트", {}],
    ["SG-03 다른 포트", { PORT: "3917" }],
  ] as const)("darwin install — %s: 종료 1, plist 불변, launchctl 변경 0회, 폴더·포트·경로·--force 안내", async (_, extra) => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER, ...extra });
    const before = f.bytes();
    const h = cli(f, "darwin");
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(f.bytes()).toBe(before);
    expect(serviceChanges(f)).toEqual([]);
    expect(h.calls).not.toContain("install");
    const err = h.err.join("");
    expect(err).toContain(OTHER);
    expect(err).toContain(`포트 ${"PORT" in extra ? extra.PORT : "3000"}`);
    expect(err).toContain(f.definitionPath);
    expect(err).toContain("sponge gateway install --force");
  });

  it("SG-04 darwin uninstall — 종료 1, plist 남고 불변, bootout 0회, 안내", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER, PORT: "3917" });
    const before = f.bytes();
    const h = cli(f, "darwin");
    expect(await handleGatewayCommand(["uninstall"], h.deps)).toBe(1);
    expect(f.bytes()).toBe(before);
    expect(serviceChanges(f)).toEqual([]);
    const err = h.err.join("");
    expect(err).toContain(OTHER);
    expect(err).toContain("포트 3917");
    expect(err).toContain(f.definitionPath);
    expect(err).toContain("sponge gateway uninstall --force");
    expect(h.out.join("")).toBe("");
  });

  it("SG-05 linux install — 종료 1, unit 불변, systemctl 변경 0회", async () => {
    const f = fixture("linux", { SPONGE_DATA_DIR: OTHER });
    const before = f.bytes();
    const h = cli(f, "linux");
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(f.bytes()).toBe(before);
    expect(serviceChanges(f)).toEqual([]);
  });

  it("SG-06 linux uninstall — 종료 1, unit 남음, disable 0회", async () => {
    const f = fixture("linux", { SPONGE_DATA_DIR: OTHER });
    const before = f.bytes();
    const h = cli(f, "linux");
    expect(await handleGatewayCommand(["uninstall"], h.deps)).toBe(1);
    expect(f.bytes()).toBe(before);
    expect(serviceChanges(f)).toEqual([]);
  });

  it("SG-07·SG-08 installService·uninstallService 가 foreign 결과를 돌려준다", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER, PORT: "3917" });
    const h = cli(f, "darwin");
    const expected = { status: "foreign", dataDir: OTHER, port: 3917, definitionPath: f.definitionPath };
    expect(await installService(h.deps)).toEqual(expected);
    expect(await uninstallService(h.deps)).toEqual(expected);
  });

  it("SG-09 정의의 폴더 표기가 상대·끝 슬래시여도 실제로 다른 폴더면 막는다", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: `${OTHER}/./` });
    const h = cli(f, "darwin");
    expect(await installService(h.deps)).toMatchObject({ status: "foreign", dataDir: OTHER });
  });

  it("SG-10 이 폴더 Gateway 가 떠 있어도 멈추기 전에 막는다 — 정지 신호 0회", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER });
    const h = cli(f, "darwin", {}, { pid: 4242 });
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(1);
    expect(h.calls.filter((c) => c.startsWith("sigterm") || c.startsWith("wait-stopped"))).toEqual([]);
    expect(h.world.pid).toBe(4242);
  });
});

describe("이 폴더의 정의·정의 없음·읽기 실패 — 지금처럼 진행 (SG-11~SG-14, SG-19)", () => {
  it("SG-12 같은 폴더·다른 PORT — install 이 새 PORT 로 다시 쓰고 bootout→bootstrap, 안내 없음", async () => {
    const f = fixture("darwin", { PORT: "3917" });
    const h = cli(f, "darwin", { PORT: "3999" }, UP);
    expect(await handleGatewayCommand(["install"], h.deps)).toBe(0);
    expect(f.bytes()).toContain("3999");
    expect(serviceChanges(f)).toEqual([
      `launchctl bootout gui/501/com.sponge.gateway`,
      `launchctl bootstrap gui/501 ${f.definitionPath}`,
    ]);
    expect(h.err.join("")).not.toContain("--force");
  });

  it("SG-13 같은 폴더(표기만 다름)·같은 포트 — install·uninstall 이 진행된다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-service-guard-data-"));
    homes.push(dir);
    const f = fixture("darwin", { SPONGE_DATA_DIR: `${dir}/./` });
    const h = cli(f, "darwin", { SPONGE_DATA_DIR: dir });
    expect((await installService(h.deps)).status).toBe("installed");
    expect((await uninstallService(h.deps)).status).toBe("removed");
    expect(f.bytes()).toBeUndefined();
  });

  it("SG-14 같은 폴더·다른 포트 — uninstall 이 지금처럼 해제한다", async () => {
    const f = fixture("darwin", { PORT: "3917" });
    const h = cli(f, "darwin");
    expect(await handleGatewayCommand(["uninstall"], h.deps)).toBe(0);
    expect(f.bytes()).toBeUndefined();
    expect(serviceChanges(f)).toContain("launchctl bootout gui/501/com.sponge.gateway");
  });

  it("SG-11 정의 없음 — install 은 쓰고 등록, uninstall 은 지금 결과", async () => {
    const f = fixture("linux", undefined);
    const h = cli(f, "linux");
    expect((await uninstallService(h.deps)).status).toBe("not-installed");
    expect((await installService(h.deps)).status).toBe("installed");
    expect(f.bytes()).toBeDefined();
  });

  it("SG-19 정의를 읽지 못하면(디렉터리) 가드가 막지 않는다 — 쓰기 실패는 기존 오류로", async () => {
    const f = fixture("darwin", undefined);
    fs.mkdirSync(f.definitionPath, { recursive: true });
    const h = cli(f, "darwin");
    const result = await installService(h.deps);
    expect(result.status).toBe("failed");
    expect(h.err.join("")).not.toContain("--force");
  });
});

describe("--force (SG-15~SG-17)", () => {
  it("SG-15 install --force — 남의 정의를 이 폴더 것으로 덮고 bootout·bootstrap", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER });
    const h = cli(f, "darwin", {}, UP);
    expect(await handleGatewayCommand(["install", "--force"], h.deps)).toBe(0);
    expect(f.bytes()).not.toContain(OTHER);
    expect(serviceChanges(f)).toEqual([
      `launchctl bootout gui/501/com.sponge.gateway`,
      `launchctl bootstrap gui/501 ${f.definitionPath}`,
    ]);
    expect(h.err.join("")).not.toContain("--force");
  });

  it("SG-16 uninstall --force — 남의 정의를 지우고 bootout", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER });
    const h = cli(f, "darwin");
    expect(await handleGatewayCommand(["uninstall", "--force"], h.deps)).toBe(0);
    expect(f.bytes()).toBeUndefined();
    expect(serviceChanges(f)).toContain("launchctl bootout gui/501/com.sponge.gateway");
  });

  it("SG-17 오타·모르는 인자는 막힌 쪽 — 안내에 바른 이름, 정의 없으면 지금처럼 무시", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER });
    const before = f.bytes();
    for (const flag of ["--froce", "--yes"]) {
      const h = cli(f, "darwin");
      expect(await handleGatewayCommand(["install", flag], h.deps)).toBe(1);
      expect(h.err.join("")).toContain("sponge gateway install --force");
    }
    expect(f.bytes()).toBe(before);
    const none = fixture("darwin", undefined);
    const h = cli(none, "darwin", {}, UP);
    expect(await handleGatewayCommand(["install", "--froce"], h.deps)).toBe(0);
  });
});

describe("SG-18 ko·en 안내", () => {
  it.each(["ko", "en"] as const)("%s — 폴더·포트·경로·--force, en 에는 한글 없음", async (locale) => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER, PORT: "3917" });
    for (const sub of ["install", "uninstall"]) {
      const h = cli(f, "darwin", {}, {}, locale);
      expect(await handleGatewayCommand([sub], h.deps)).toBe(1);
      const err = h.err.join("");
      for (const part of [OTHER, "3917", f.definitionPath, `sponge gateway ${sub} --force`]) expect(err).toContain(part);
      if (locale === "en") expect(err).not.toMatch(/[가-힣]/);
    }
  });
});

describe("sponge setup — 상시 모드를 골라도 남의 정의를 바꾸지 않는다 (SG-20~SG-33)", () => {
  it("SG-20 이 폴더 Gateway 가 떠 있어도(계획 stop,install,verify) 정지·등록 0회, 실패 install 에 안내", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER, PORT: "3917" });
    const before = f.bytes();
    const h = cli(f, "darwin", {}, { pid: 4242 });
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.failure?.kind).toBe("install");
    expect(outcome.failure?.detail).toContain(OTHER);
    expect(outcome.failure?.detail).toContain("3917");
    expect(outcome.failure?.detail).toContain("sponge gateway install --force");
    expect(h.calls.filter((c) => c.startsWith("sigterm") || c === "install")).toEqual([]);
    expect(h.reads).not.toContain("rpc-status");
    expect(serviceChanges(f)).toEqual([]);
    expect(f.bytes()).toBe(before);
  });

  it("SG-30·SG-31 Gateway 꺼짐(계획 install,verify) — 등록 0회, 실행 방식은 세션으로 읽힌다", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER });
    const h = cli(f, "darwin");
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.failure?.kind).toBe("install");
    expect(outcome.mode).toBe("session");
    expect(outcome.daemonLogPath).toBeUndefined();
    expect(serviceChanges(f)).toEqual([]);
  });

  it("SG-21 세션 모드 선택 — 해제 단계 없음, 정의 불변", async () => {
    const f = fixture("darwin", { SPONGE_DATA_DIR: OTHER });
    const before = f.bytes();
    const h = cli(f, "darwin");
    const outcome = await applyRunMode(h.deps, { mode: "session" });
    expect(outcome.failure).toBeUndefined();
    expect(f.bytes()).toBe(before);
    expect(serviceChanges(f)).toEqual([]);
  });

  it("SG-33 같은 폴더·다른 포트 — 상시 모드 선택이 install 을 실행한다", async () => {
    const f = fixture("darwin", { PORT: "3917" });
    const h = cli(f, "darwin");
    const outcome = await applyRunMode(h.deps, { mode: "service" });
    expect(outcome.failure?.detail ?? "").not.toContain("--force");
    expect(serviceChanges(f)).toContain(`launchctl bootstrap gui/501 ${f.definitionPath}`);
  });
});
