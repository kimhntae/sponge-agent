import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  renderLaunchdPlist,
  renderSystemdUnit,
  type DaemonSpec,
} from "../../../src/core/daemon/service-definition.js";
import {
  daemonDefinitionFreshness,
  readDaemonDefinition,
  daemonStatus,
  installDaemon,
  launchdPlistPath,
  serviceAvailability,
  startDaemon,
  stopPendingDaemon,
  systemdUnitPath,
  uninstallDaemon,
  type CommandResult,
  type RunCommand,
  type ServiceManagerDeps,
} from "../../../src/platform/daemon/service-manager.js";

const tmpDirs: string[] = [];

function makeHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-daemon-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeSpec(home: string, port = "3000"): DaemonSpec {
  return {
    label: "com.sponge.gateway",
    nodePath: "/usr/local/bin/node",
    entryPath: "/opt/sponge/bin/sponge.js",
    workingDir: path.join(home, ".sponge"),
    env: { PORT: port },
    logPath: path.join(home, ".sponge", "daemon.log"),
  };
}

const OK: CommandResult = { code: 0, stdout: "", stderr: "" };

interface Harness {
  deps: ServiceManagerDeps;
  calls: string[];
  home: string;
}

/** `respond`가 명령 줄(`cmd arg…`)별 응답을 정한다. 기본은 성공. */
function harness(platform: NodeJS.Platform, respond: (line: string) => CommandResult | Error = () => OK): Harness {
  const home = makeHome();
  const calls: string[] = [];
  const runCommand: RunCommand = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const response = respond(line);
    if (response instanceof Error) throw response;
    return response;
  };
  return { deps: { platform, homeDir: home, uid: 501, runCommand }, calls, home };
}

const LABEL_TARGET = "gui/501/com.sponge.gateway";
const notLoaded = (line: string): CommandResult =>
  line === `launchctl print ${LABEL_TARGET}` ? { code: 113, stdout: "", stderr: "Could not find service" } : OK;

describe("macOS (launchd)", () => {
  it("install이 plist를 LaunchAgents에 쓰고 bootstrap을 호출한다", async () => {
    const h = harness("darwin", notLoaded);
    const spec = makeSpec(h.home);
    const result = await installDaemon(h.deps, spec);
    const plistPath = path.join(h.home, "Library", "LaunchAgents", "com.sponge.gateway.plist");

    expect(result).toEqual({ ok: true, value: { status: "installed", definitionPath: plistPath } });
    expect(fs.readFileSync(plistPath, "utf-8")).toBe(renderLaunchdPlist(spec));
    expect(h.calls).toContain(`launchctl bootstrap gui/501 ${plistPath}`);
    expect(h.calls.some((c) => c.startsWith("launchctl bootout"))).toBe(false);
    // launchd는 로그 디렉토리를 만들어주지 않는다
    expect(fs.existsSync(path.dirname(spec.logPath))).toBe(true);
  });

  it("이미 로드돼 있으면 bootout이 bootstrap보다 먼저 호출된다", async () => {
    const h = harness("darwin");
    await installDaemon(h.deps, makeSpec(h.home));
    const bootout = h.calls.findIndex((c) => c === `launchctl bootout ${LABEL_TARGET}`);
    const bootstrap = h.calls.findIndex((c) => c.startsWith("launchctl bootstrap"));
    expect(bootout).toBeGreaterThanOrEqual(0);
    expect(bootout).toBeLessThan(bootstrap);
  });

  it("install을 두 번 호출해도 성공하고 정의는 최신 내용이다", async () => {
    let loaded = false;
    const h = harness("darwin", (line) => {
      if (line === `launchctl print ${LABEL_TARGET}`) return loaded ? OK : { code: 113, stdout: "", stderr: "" };
      if (line.startsWith("launchctl bootstrap")) loaded = true;
      if (line.startsWith("launchctl bootout")) loaded = false;
      return OK;
    });
    const first = await installDaemon(h.deps, makeSpec(h.home, "3000"));
    h.calls.length = 0;
    const second = await installDaemon(h.deps, makeSpec(h.home, "3100"));

    expect(first.ok && second.ok).toBe(true);
    const plist = fs.readFileSync(launchdPlistPath(h.home), "utf-8");
    expect(plist).toContain("<string>3100</string>");
    expect(plist).not.toContain("<string>3000</string>");
    expect(h.calls.findIndex((c) => c.startsWith("launchctl bootout"))).toBeLessThan(
      h.calls.findIndex((c) => c.startsWith("launchctl bootstrap")),
    );
  });

  it("uninstall이 bootout하고 plist를 삭제한다", async () => {
    const h = harness("darwin");
    await installDaemon(h.deps, makeSpec(h.home));
    h.calls.length = 0;
    const result = await uninstallDaemon(h.deps);

    expect(result).toEqual({ ok: true, value: { status: "removed", definitionPath: launchdPlistPath(h.home) } });
    expect(h.calls).toContain(`launchctl bootout ${LABEL_TARGET}`);
    expect(fs.existsSync(launchdPlistPath(h.home))).toBe(false);
  });

  it("설치돼 있지 않을 때 uninstall은 오류 없이 not-installed다", async () => {
    const h = harness("darwin", notLoaded);
    expect(await uninstallDaemon(h.deps)).toEqual({ ok: true, value: { status: "not-installed" } });
    expect(h.calls.some((c) => c.startsWith("launchctl bootout"))).toBe(false);
  });

  it("정의 파일을 지울 수 없으면(없음이 아닌 오류) not-installed로 바꾸지 않고 실패를 돌려준다", async () => {
    const h = harness("darwin", notLoaded);
    // plist 자리에 비어 있지 않은 폴더가 있다 — 삭제가 ENOENT가 아닌 오류로 실패한다.
    const plistPath = launchdPlistPath(h.home);
    fs.mkdirSync(plistPath, { recursive: true });
    fs.writeFileSync(path.join(plistPath, "keep.txt"), "x", "utf-8");

    const result = await uninstallDaemon(h.deps);
    expect(result.ok).toBe(false);
    expect(h.calls.some((c) => c.startsWith("launchctl bootout"))).toBe(false);
    expect(fs.existsSync(path.join(plistPath, "keep.txt"))).toBe(true);
  });

  it("파일은 없지만 서비스만 로드돼 있어도 uninstall이 내린다", async () => {
    const h = harness("darwin");
    const result = await uninstallDaemon(h.deps);
    expect(result.ok && result.value.status).toBe("removed");
    expect(h.calls).toContain(`launchctl bootout ${LABEL_TARGET}`);
  });

  it("status가 실행 중이면 pid를 파싱한다", async () => {
    const h = harness("darwin", (line) =>
      line === `launchctl print ${LABEL_TARGET}` ? { code: 0, stdout: "svc = {\n\tstate = running\n\tpid = 4242\n}", stderr: "" } : OK,
    );
    await installDaemon(h.deps, makeSpec(h.home));
    const status = await daemonStatus(h.deps);
    expect(status).toEqual({
      ok: true,
      value: { status: "ok", installed: true, running: true, pid: 4242, definitionPath: launchdPlistPath(h.home) },
    });
  });

  it("status가 설치됐지만 실행 중 아님·미설치를 구분한다", async () => {
    const stopped = harness("darwin", (line) =>
      line === `launchctl print ${LABEL_TARGET}` ? { code: 0, stdout: "state = not running", stderr: "" } : OK,
    );
    await installDaemon(stopped.deps, makeSpec(stopped.home));
    const a = await daemonStatus(stopped.deps);
    expect(a.ok && a.value.status === "ok" && [a.value.installed, a.value.running, a.value.pid]).toEqual([true, false, undefined]);

    const absent = harness("darwin", notLoaded);
    const b = await daemonStatus(absent.deps);
    expect(b.ok && b.value.status === "ok" && [b.value.installed, b.value.running]).toEqual([false, false]);
  });

  it("bootstrap 실패는 throw가 아니라 stderr와 정의 경로를 담은 오류다", async () => {
    const h = harness("darwin", (line) =>
      line.startsWith("launchctl bootstrap")
        ? { code: 5, stdout: "", stderr: "Bootstrap failed: 5" }
        : notLoaded(line),
    );
    const result = await installDaemon(h.deps, makeSpec(h.home));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Bootstrap failed: 5");
      expect(result.error).toContain(launchdPlistPath(h.home));
    }
  });

  it("실패 뒤 재설치가 성공할 수 있다 — 쓴 정의 파일은 남는다", async () => {
    let failBootstrap = true;
    const h = harness("darwin", (line) => {
      if (line.startsWith("launchctl bootstrap") && failBootstrap) return { code: 5, stdout: "", stderr: "boom" };
      return notLoaded(line);
    });
    expect((await installDaemon(h.deps, makeSpec(h.home))).ok).toBe(false);
    expect(fs.existsSync(launchdPlistPath(h.home))).toBe(true);
    failBootstrap = false;
    expect((await installDaemon(h.deps, makeSpec(h.home))).ok).toBe(true);
  });

  it("runCommand가 reject해도(launchctl 없음) 오류 Result로 바꾼다", async () => {
    const h = harness("darwin", () => Object.assign(new Error("spawn launchctl ENOENT"), { code: "ENOENT" }));
    const result = await installDaemon(h.deps, makeSpec(h.home));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("launchctl");
  });
});

describe("Linux (systemd --user)", () => {
  const UNIT = "sponge-gateway.service";

  it("install이 unit을 쓰고 daemon-reload → enable --now 순서로 호출한다", async () => {
    const h = harness("linux");
    const spec = makeSpec(h.home);
    const result = await installDaemon(h.deps, spec);

    expect(result).toEqual({ ok: true, value: { status: "installed", definitionPath: systemdUnitPath(h.home) } });
    expect(fs.readFileSync(systemdUnitPath(h.home), "utf-8")).toBe(renderSystemdUnit(spec));
    const reload = h.calls.indexOf("systemctl --user daemon-reload");
    const enable = h.calls.indexOf(`systemctl --user enable --now ${UNIT}`);
    expect(reload).toBeGreaterThanOrEqual(0);
    expect(reload).toBeLessThan(enable);
    // 이미 실행 중이어도 새 정의로 갱신되도록 restart까지 한다
    expect(h.calls.indexOf(`systemctl --user restart ${UNIT}`)).toBeGreaterThan(enable);
  });

  it("uninstall이 disable --now 후 파일을 삭제하고 daemon-reload 한다", async () => {
    const h = harness("linux");
    await installDaemon(h.deps, makeSpec(h.home));
    h.calls.length = 0;
    const result = await uninstallDaemon(h.deps);

    expect(result.ok && result.value.status).toBe("removed");
    expect(h.calls[0]).toBe(`systemctl --user disable --now ${UNIT}`);
    expect(h.calls).toContain("systemctl --user daemon-reload");
    expect(fs.existsSync(systemdUnitPath(h.home))).toBe(false);
  });

  it("파일이 없으면 uninstall은 not-installed이고 systemctl을 부르지 않는다", async () => {
    const h = harness("linux");
    expect(await uninstallDaemon(h.deps)).toEqual({ ok: true, value: { status: "not-installed" } });
    expect(h.calls).toEqual([]);
  });

  it("status가 is-active와 MainPID로 판단한다", async () => {
    const active = harness("linux", (line) => {
      if (line.includes("is-active")) return { code: 0, stdout: "active\n", stderr: "" };
      if (line.includes("show -p MainPID")) return { code: 0, stdout: "MainPID=777\n", stderr: "" };
      return OK;
    });
    await installDaemon(active.deps, makeSpec(active.home));
    const a = await daemonStatus(active.deps);
    expect(a.ok && a.value.status === "ok" && [a.value.running, a.value.pid]).toEqual([true, 777]);

    const inactive = harness("linux", (line) => (line.includes("is-active") ? { code: 3, stdout: "inactive\n", stderr: "" } : OK));
    const b = await daemonStatus(inactive.deps);
    expect(b.ok && b.value.status === "ok" && [b.value.installed, b.value.running, b.value.pid]).toEqual([false, false, undefined]);
  });
});

describe("지원하지 않는 플랫폼", () => {
  it("win32는 unsupported를 반환하고 명령도 파일도 만들지 않는다", async () => {
    const h = harness("win32");
    const outcomes = [
      await installDaemon(h.deps, makeSpec(h.home)),
      await uninstallDaemon(h.deps),
      await daemonStatus(h.deps),
    ];
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: true, value: { status: "unsupported", platform: "win32" } });
    }
    expect(h.calls).toEqual([]);
    expect(fs.readdirSync(h.home)).toEqual([]);
  });
});

describe("startDaemon — 등록된 서비스 시작 (D6)", () => {
  const plistBytes = (home: string) => fs.readFileSync(launchdPlistPath(home), "utf-8");

  it("U-17·U-23 launchd에 로드돼 있으면 kickstart만 부르고 정의 파일을 다시 쓰지 않는다", async () => {
    const h = harness("darwin");
    await installDaemon(h.deps, makeSpec(h.home));
    const before = plistBytes(h.home);
    const mtime = fs.statSync(launchdPlistPath(h.home)).mtimeMs;
    h.calls.length = 0;

    const result = await startDaemon(h.deps);

    expect(result).toEqual({ ok: true, value: { status: "started", definitionPath: launchdPlistPath(h.home) } });
    expect(h.calls).toEqual([`launchctl print ${LABEL_TARGET}`, `launchctl kickstart ${LABEL_TARGET}`]);
    expect(plistBytes(h.home)).toBe(before);
    expect(fs.statSync(launchdPlistPath(h.home)).mtimeMs).toBe(mtime);
  });

  it("U-18·U-24 정의 파일은 있는데 로드 안 됐으면 bootstrap으로 올리고, 그 상태도 installed다", async () => {
    const h = harness("darwin", notLoaded);
    await installDaemon(h.deps, makeSpec(h.home));
    h.calls.length = 0;

    const status = await daemonStatus(h.deps);
    expect(status.ok && status.value.status === "ok" && [status.value.installed, status.value.running]).toEqual([true, false]);
    h.calls.length = 0;

    const result = await startDaemon(h.deps);
    expect(result.ok && result.value.status).toBe("started");
    expect(h.calls).toEqual([
      `launchctl print ${LABEL_TARGET}`,
      `launchctl bootstrap gui/501 ${launchdPlistPath(h.home)}`,
    ]);
  });

  it("U-19 정의 파일이 없으면 명령을 부르지 않고 not-installed다 (암묵 install 없음)", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const h = harness(platform);
      expect(await startDaemon(h.deps)).toEqual({ ok: true, value: { status: "not-installed" } });
      expect(h.calls).toEqual([]);
      expect(fs.readdirSync(h.home)).toEqual([]);
    }
  });

  it("U-20·U-23 systemd는 systemctl --user start를 부르고 unit 파일을 다시 쓰지 않는다", async () => {
    const h = harness("linux");
    await installDaemon(h.deps, makeSpec(h.home));
    const before = fs.readFileSync(systemdUnitPath(h.home), "utf-8");
    h.calls.length = 0;

    const result = await startDaemon(h.deps);

    expect(result).toEqual({ ok: true, value: { status: "started", definitionPath: systemdUnitPath(h.home) } });
    expect(h.calls).toEqual(["systemctl --user start sponge-gateway.service"]);
    expect(fs.readFileSync(systemdUnitPath(h.home), "utf-8")).toBe(before);
  });

  it("U-21 서비스 매니저가 비0으로 끝나면 던지지 않고 stderr를 담은 오류를 돌려준다", async () => {
    const mac = harness("darwin", (line) =>
      line.startsWith("launchctl kickstart") ? { code: 1, stdout: "", stderr: "kickstart boom" } : OK,
    );
    await installDaemon(mac.deps, makeSpec(mac.home));
    const macResult = await startDaemon(mac.deps);
    expect(macResult.ok).toBe(false);
    expect(!macResult.ok && macResult.error).toContain("kickstart boom");

    const linux = harness("linux", (line) =>
      line === "systemctl --user start sponge-gateway.service" ? { code: 5, stdout: "", stderr: "unit failed" } : OK,
    );
    await installDaemon(linux.deps, makeSpec(linux.home));
    const linuxResult = await startDaemon(linux.deps);
    expect(!linuxResult.ok && linuxResult.error).toContain("unit failed");
  });

  it("U-22 미지원 플랫폼은 명령 없이 unsupported다", async () => {
    const h = harness("win32");
    expect(await startDaemon(h.deps)).toEqual({ ok: true, value: { status: "unsupported", platform: "win32" } });
    expect(h.calls).toEqual([]);
  });
});

describe("serviceAvailability (3단계 D3)", () => {
  it("S-35 macOS는 명령을 부르지 않고 가능하다", async () => {
    const h = harness("darwin");
    expect(await serviceAvailability(h.deps)).toEqual({ available: true });
    expect(h.calls).toEqual([]);
  });

  it("S-36 Linux — show-environment가 0이면 가능하고 그 명령만 부른다", async () => {
    const h = harness("linux");
    expect(await serviceAvailability(h.deps)).toEqual({ available: true });
    expect(h.calls).toEqual(["systemctl --user show-environment"]);
  });

  it("S-37 Linux — 비0이면 user systemd에 닿지 않는 것이다", async () => {
    const h = harness("linux", () => ({ code: 1, stdout: "", stderr: "Failed to connect to bus" }));
    expect(await serviceAvailability(h.deps)).toEqual({ available: false, reason: "systemd-unreachable" });
  });

  it("S-38 Linux — systemctl이 없어도 던지지 않는다", async () => {
    const h = harness("linux", () => new Error("spawn systemctl ENOENT"));
    expect(await serviceAvailability(h.deps)).toEqual({ available: false, reason: "systemd-unreachable" });
  });

  it.each(["win32", "freebsd", "aix"] as const)("S-39 %s는 지원하지 않고 명령을 부르지 않는다", async (platform) => {
    const h = harness(platform);
    expect(await serviceAvailability(h.deps)).toEqual({ available: false, reason: "unsupported-platform" });
    expect(h.calls).toEqual([]);
  });
});

// 2026-10-13 — 실패 문장은 영어로 고정이고, 도구의 출력과 정의 파일 경로는 그대로 싣는다 (design §5 SVC-1~3).
describe("서비스 매니저의 실패 문장", () => {
  const HANGUL = /[가-힣]/;
  const errorOf = (result: { ok: true } | { ok: false; error: string }): string => {
    if (result.ok) throw new Error("실패여야 한다");
    return result.error;
  };

  it("SVC-1 launchd — 도구의 stderr 를 글자 그대로, 명령과 정의 파일 경로와 함께 싣는다", async () => {
    const h = harness("darwin", (line) =>
      line.startsWith("launchctl bootstrap") ? { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" } : notLoaded(line),
    );
    const error = errorOf(await installDaemon(h.deps, makeSpec(h.home)));
    expect(error).not.toMatch(HANGUL);
    expect(error).toContain("Bootstrap failed: 5: Input/output error");
    expect(error).toContain("launchctl bootstrap");
    expect(error).toContain(" failed: ");
    expect(error).toContain(`(definition file: ${launchdPlistPath(h.home)})`);
  });

  it("SVC-2 명령을 띄우지 못했을 때와 systemd 쪽 — 사유와 명령 이름을 싣는다", async () => {
    const missing = harness("darwin", () => Object.assign(new Error("spawn launchctl ENOENT"), { code: "ENOENT" }));
    const spawnError = errorOf(await installDaemon(missing.deps, makeSpec(missing.home)));
    expect(spawnError).not.toMatch(HANGUL);
    expect(spawnError).toContain("could not run launchctl: spawn launchctl ENOENT");

    const linux = harness("linux", (line) =>
      line.startsWith("systemctl --user enable") ? { code: 1, stdout: "", stderr: "Failed to connect to bus" } : OK,
    );
    const busError = errorOf(await installDaemon(linux.deps, makeSpec(linux.home)));
    expect(busError).not.toMatch(HANGUL);
    expect(busError).toContain("Failed to connect to bus");
    expect(busError).toContain("systemctl --user enable");
    expect(busError).toContain(`(definition file: ${systemdUnitPath(linux.home)})`);
  });

  it("SVC-3 출력이 없으면 종료 코드를, 파일을 다루다 실패하면 그 사유를 싣는다", async () => {
    const silent = harness("darwin", (line) => (line.startsWith("launchctl kickstart") ? { code: 3, stdout: "", stderr: "" } : OK));
    await installDaemon(silent.deps, makeSpec(silent.home));
    const noOutput = errorOf(await startDaemon(silent.deps));
    expect(noOutput).not.toMatch(HANGUL);
    expect(noOutput).toContain("exit code 3");
    expect(noOutput).toContain("launchctl kickstart");

    const blocked = harness("darwin", notLoaded);
    const plistPath = launchdPlistPath(blocked.home);
    fs.mkdirSync(plistPath, { recursive: true });
    fs.writeFileSync(path.join(plistPath, "keep.txt"), "x", "utf-8");
    const fileError = errorOf(await uninstallDaemon(blocked.deps));
    expect(fileError).not.toMatch(HANGUL);
    expect(fileError.startsWith("file operation failed: ")).toBe(true);
  });
});

describe("daemonDefinitionFreshness (T-1286)", () => {
  type WarnCall = [string, Record<string, unknown> | undefined];
  function recordingLogger(): { warn: (event: string, fields?: Record<string, unknown>) => void; calls: WarnCall[] } {
    const calls: WarnCall[] = [];
    return { calls, warn: (event, fields) => calls.push([event, fields]) };
  }

  function write(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf-8");
  }

  /** 판정 중 읽은 경로를 모은다 — 모두 임시 홈 아래여야 한다(P7). */
  function readsDuring<T>(action: () => T): { value: T; paths: string[] } {
    const spy = vi.spyOn(fs, "readFileSync");
    try {
      const value = action();
      return { value, paths: spy.mock.calls.map((call) => String(call[0])) };
    } finally {
      spy.mockRestore();
    }
  }

  it("P1·P7 darwin — 지금 install 이 쓴 plist 는 current, 로그 없음, 읽은 경로는 임시 홈 아래뿐", () => {
    const home = makeHome();
    write(launchdPlistPath(home), renderLaunchdPlist(makeSpec(home)));
    const logger = recordingLogger();
    const { value, paths } = readsDuring(() => daemonDefinitionFreshness({ platform: "darwin", homeDir: home }, logger));
    expect(value).toBe("current");
    expect(logger.calls).toEqual([]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p.startsWith(home))).toBe(true);
  });

  it("P2 darwin — T-1265 이전 plist 는 stale, 로그 없음", () => {
    const home = makeHome();
    const old = renderLaunchdPlist(makeSpec(home)).replace("  <key>ThrottleInterval</key>\n  <integer>60</integer>\n", "");
    write(launchdPlistPath(home), old);
    const logger = recordingLogger();
    expect(daemonDefinitionFreshness({ platform: "darwin", homeDir: home }, logger)).toBe("stale");
    expect(logger.calls).toEqual([]);
  });

  it("PM-35 P8 로더를 직접 부르던 정의(T-2304 이전)는 launchd·systemd 모두 stale", () => {
    const logger = recordingLogger();
    const mac = makeHome();
    const plist = renderLaunchdPlist(makeSpec(mac));
    const oldPlist = plist.replace(
      /<string>\/opt\/sponge\/bin\/sponge\.js<\/string>\s*<string>gateway<\/string>\s*<string>run<\/string>/,
      "<string>--import</string>\n    <string>/opt/sponge/loader.mjs</string>\n    <string>/opt/sponge/src/entrypoints/gateway/index.ts</string>",
    );
    expect(oldPlist).not.toBe(plist);
    write(launchdPlistPath(mac), oldPlist);
    const linux = makeHome();
    const unit = renderSystemdUnit(makeSpec(linux));
    const oldUnit = unit.replace('"/opt/sponge/bin/sponge.js" "gateway" "run"', '"--import" "/opt/sponge/loader.mjs" "/opt/sponge/src/entrypoints/gateway/index.ts"');
    expect(oldUnit).not.toBe(unit);
    write(systemdUnitPath(linux), oldUnit);
    expect(daemonDefinitionFreshness({ platform: "darwin", homeDir: mac }, logger)).toBe("stale");
    expect(daemonDefinitionFreshness({ platform: "linux", homeDir: linux }, logger)).toBe("stale");
    expect(logger.calls).toEqual([]);
  });

  it("P3 darwin — 정의 파일이 없으면 unknown, 로그 없음", () => {
    const logger = recordingLogger();
    expect(daemonDefinitionFreshness({ platform: "darwin", homeDir: makeHome() }, logger)).toBe("unknown");
    expect(logger.calls).toEqual([]);
  });

  it("P4·P7 linux — unit 이 최신·옛 정의·없음이면 current·stale·unknown, 읽은 경로는 임시 홈 아래뿐", () => {
    const logger = recordingLogger();
    const current = makeHome();
    write(systemdUnitPath(current), renderSystemdUnit(makeSpec(current)));
    const stale = makeHome();
    write(systemdUnitPath(stale), renderSystemdUnit(makeSpec(stale)).replace("RestartPreventExitStatus=78\n", ""));
    const absent = makeHome();
    const homes = [current, stale, absent];
    const { value, paths } = readsDuring(() =>
      homes.map((home) => daemonDefinitionFreshness({ platform: "linux", homeDir: home }, logger)),
    );
    expect(value).toEqual(["current", "stale", "unknown"]);
    expect(logger.calls).toEqual([]);
    expect(paths.every((p) => homes.some((home) => p.startsWith(home)))).toBe(true);
  });

  it("P5 읽기 실패(정의 경로가 디렉터리)는 unknown 이고 daemon.definition_read_failed 를 한 번 남긴다", () => {
    const home = makeHome();
    fs.mkdirSync(launchdPlistPath(home), { recursive: true });
    const logger = recordingLogger();
    expect(daemonDefinitionFreshness({ platform: "darwin", homeDir: home }, logger)).toBe("unknown");
    expect(logger.calls).toHaveLength(1);
    const [event, fields] = logger.calls[0] ?? [];
    expect(event).toBe("daemon.definition_read_failed");
    expect(fields?.["path"]).toBe(launchdPlistPath(home));
    expect(typeof fields?.["error"]).toBe("string");
  });

  it("P6 미지원 플랫폼은 파일을 읽지 않고 unknown", () => {
    const logger = recordingLogger();
    const { value, paths } = readsDuring(() => daemonDefinitionFreshness({ platform: "win32", homeDir: makeHome() }, logger));
    expect(value).toBe("unknown");
    expect(paths).toEqual([]);
    expect(logger.calls).toEqual([]);
  });
});

describe("stopPendingDaemon — 실행 중인 Gateway 없이 로드된 서비스만 내린다 (T-1418)", () => {
  const PENDING_PRINT: CommandResult = { code: 0, stdout: "gui/501/com.sponge.gateway = {\n\tstate = spawn scheduled\n}\n", stderr: "" };
  const RUNNING_PRINT: CommandResult = { code: 0, stdout: "gui/501/com.sponge.gateway = {\n\tstate = running\n\tpid = 12345\n}\n", stderr: "" };

  it("T1418-M1 로드돼 있고 pid 가 없으면 bootout 하고 unloaded", async () => {
    const h = harness("darwin", (line) => (line.startsWith("launchctl print") ? PENDING_PRINT : OK));
    const result = await stopPendingDaemon(h.deps);
    expect(result).toEqual({ ok: true, value: { status: "unloaded", definitionPath: launchdPlistPath(h.home) } });
    expect(h.calls).toEqual([`launchctl print ${LABEL_TARGET}`, `launchctl bootout ${LABEL_TARGET}`]);
  });

  it("T1418-M2 pid 가 있는 job 은 건드리지 않는다 — 다른 데이터 폴더로 도는 서비스일 수 있다", async () => {
    const h = harness("darwin", (line) => (line.startsWith("launchctl print") ? RUNNING_PRINT : OK));
    expect(await stopPendingDaemon(h.deps)).toEqual({ ok: true, value: { status: "none" } });
    expect(h.calls).toEqual([`launchctl print ${LABEL_TARGET}`]);
  });

  it("T1418-M3 로드돼 있지 않으면 bootout 없이 none", async () => {
    const h = harness("darwin", (line) => (line.startsWith("launchctl print") ? { code: 113, stdout: "", stderr: "not found" } : OK));
    expect(await stopPendingDaemon(h.deps)).toEqual({ ok: true, value: { status: "none" } });
    expect(h.calls).toEqual([`launchctl print ${LABEL_TARGET}`]);
  });

  it("T1418-M4 systemd·미지원 플랫폼은 외부 명령 없이 none", async () => {
    for (const platform of ["linux", "win32"] as const) {
      const h = harness(platform);
      expect(await stopPendingDaemon(h.deps)).toEqual({ ok: true, value: { status: "none" } });
      expect(h.calls).toEqual([]);
    }
  });

  it("T1418-M5 bootout 이 실패하면 던지지 않고 stderr 를 담은 오류", async () => {
    const h = harness("darwin", (line) => {
      if (line.startsWith("launchctl print")) return PENDING_PRINT;
      if (line.startsWith("launchctl bootout")) return { code: 5, stdout: "", stderr: "bootout boom" };
      return OK;
    });
    const result = await stopPendingDaemon(h.deps);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("bootout boom");
  });
});

describe("readDaemonDefinition — 정의 내용 읽기 (T-1890 C2~C4)", () => {
  type WarnCall = [string, Record<string, unknown> | undefined];
  function recordingLogger(): { warn: (event: string, fields?: Record<string, unknown>) => void; calls: WarnCall[] } {
    const calls: WarnCall[] = [];
    return { calls, warn: (event, fields) => calls.push([event, fields]) };
  }

  it("C2 정의 파일이 없으면 absent, 로그 없음 (darwin·linux)", () => {
    const logger = recordingLogger();
    expect(readDaemonDefinition({ platform: "darwin", homeDir: makeHome() }, logger)).toEqual({ state: "absent" });
    expect(readDaemonDefinition({ platform: "linux", homeDir: makeHome() }, logger)).toEqual({ state: "absent" });
    expect(logger.calls).toEqual([]);
  });

  it("C3 정의가 있으면 read — spec 의 PORT·workingDir 가 파일과 같다 (darwin·linux)", () => {
    const logger = recordingLogger();
    const mac = makeHome();
    fs.mkdirSync(path.dirname(launchdPlistPath(mac)), { recursive: true });
    fs.writeFileSync(launchdPlistPath(mac), renderLaunchdPlist(makeSpec(mac, "3917")));
    const linux = makeHome();
    fs.mkdirSync(path.dirname(systemdUnitPath(linux)), { recursive: true });
    fs.writeFileSync(systemdUnitPath(linux), renderSystemdUnit(makeSpec(linux, "3917")));
    for (const [platform, home] of [["darwin", mac], ["linux", linux]] as const) {
      const read = readDaemonDefinition({ platform, homeDir: home }, logger);
      expect(read.state).toBe("read");
      if (read.state !== "read") continue;
      expect(read.spec.env["PORT"]).toBe("3917");
      expect(read.spec.workingDir).toBe(path.join(home, ".sponge"));
    }
    expect(logger.calls).toEqual([]);
  });

  it("C4 읽기 실패(정의 경로가 디렉터리)는 unreadable 이고 경고를 한 번 남긴다 · 미지원 플랫폼은 absent", () => {
    const home = makeHome();
    fs.mkdirSync(launchdPlistPath(home), { recursive: true });
    const logger = recordingLogger();
    expect(readDaemonDefinition({ platform: "darwin", homeDir: home }, logger)).toEqual({ state: "unreadable" });
    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]?.[0]).toBe("daemon.definition_read_failed");
    expect(readDaemonDefinition({ platform: "win32", homeDir: home }, logger)).toEqual({ state: "absent" });
    expect(logger.calls).toHaveLength(1);
  });
});

describe("데이터 폴더를 처음 만드는 자리 — 서비스 로그 (T-2337)", () => {
  const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
  let umask: number;
  beforeEach(() => {
    umask = process.umask();
  });
  afterEach(() => {
    process.umask(umask);
  });

  it.each([0o022, 0o002])("SA-14·SA-15 umask %o — 만든 폴더는 700, 있던 폴더는 그대로", async (mask) => {
    process.umask(mask);
    for (const platform of ["darwin", "linux"] as const) {
      const h = harness(platform, platform === "darwin" ? notLoaded : undefined);
      fs.chmodSync(h.home, 0o755);
      const logs = path.join(h.home, ".sponge", "logs");
      expect((await installDaemon(h.deps, { ...makeSpec(h.home), logPath: path.join(logs, "daemon.log") })).ok, platform).toBe(true);
      expect([h.home, path.dirname(logs), logs].map(mode), platform).toEqual(["755", "700", "700"]);
    }
  });
});
