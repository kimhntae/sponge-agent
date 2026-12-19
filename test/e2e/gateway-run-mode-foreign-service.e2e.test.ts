/**
 * T-1890 — 계정에 **다른 데이터 폴더·포트의** 서비스 정의가 있어도, 새 데이터 폴더의 첫 기동은 그 서비스를 깨우지 않고
 * 자기 Gateway 를 세션으로 띄운다. 12-06 에 실제 진입점으로 재현한 실패("Gateway 시작에 실패했습니다", 로그 폴더 없음,
 * 남의 서비스 기동)를 같은 진입점(`bin/sponge.js`)으로 지킨다.
 *
 * 격리: 샌드박스 홈에 남의 정의(plist·unit)를 쓰고, `PATH` 맨 앞에 호출을 기록만 하는 가짜 `launchctl`·`systemctl` 을 둔다 —
 * 판정이 회귀해도 실제 서비스 관리자에 닿지 않는다(라벨이 계정에 하나라 진짜 `launchctl kickstart` 는 다른 폴더의
 * 실제 서비스를 깨운다 — 이 run 의 재현이 바로 그렇게 했다).
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { canConnect } from "../helpers/gateway-boot.js";
import {
  COMMAND_TIMEOUT_MS,
  BODY_CHECK_MARGIN_MS,
  bootLogTail,
  expectServing,
  isAlive,
  spongeWith,
  useLifecycleSandbox,
  type Sandbox,
} from "../helpers/gateway-lifecycle-sandbox.js";
import { renderLaunchdPlist, renderSystemdUnit, type DaemonSpec } from "../../src/core/daemon/service-definition.js";
import { launchdPlistPath, systemdUnitPath } from "../../src/platform/daemon/service-manager.js";

const sandboxes = useLifecycleSandbox();
const TEST_TIMEOUT_MS = 3 * COMMAND_TIMEOUT_MS + BODY_CHECK_MARGIN_MS;

/** 남의 서비스 정의를 샌드박스 홈에 쓰고, 가짜 서비스 관리자를 둔 PATH 를 돌려준다. 호출 기록은 `log` 에 쌓인다. */
function foreignService(box: Sandbox): { env: Record<string, string>; log: string } {
  const otherData = path.join(box.home, "other-sponge");
  const spec: DaemonSpec = {
    label: "com.sponge.gateway",
    nodePath: process.execPath,
    loaderPath: "/nonexistent/loader.mjs",
    entryPath: "/nonexistent/gateway.ts",
    workingDir: otherData,
    env: { SPONGE_DATA_DIR: otherData, PORT: String(box.port + 1), PATH: "/usr/bin" },
    logPath: path.join(otherData, "logs", "daemon.log"),
  };
  for (const [file, text] of [
    [launchdPlistPath(box.home), renderLaunchdPlist(spec)],
    [systemdUnitPath(box.home), renderSystemdUnit(spec)],
  ] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const bin = path.join(box.home, "fake-bin");
  const log = path.join(box.home, "service-manager-calls.log");
  fs.mkdirSync(bin, { recursive: true });
  // `launchctl print` exits 113 with no pid line unless the job is loaded; here it reports a loaded job with no process,
  // the state `gateway stop` would boot out. `systemctl is-active` reports the unit inactive.
  const script = [
    "#!/bin/sh",
    `echo "$(basename "$0") $*" >> '${log}'`,
    'case "$(basename "$0") $1 $2" in',
    '  "launchctl print "*) echo "state = not running"; exit 0 ;;',
    '  "systemctl --user is-active") echo inactive; exit 3 ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  for (const name of ["launchctl", "systemctl"]) {
    fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  }
  return { env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` }, log };
}

const serviceCalls = (log: string): string[] =>
  fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter((line) => /kickstart|bootstrap|bootout| start | stop /.test(line)) : [];

describe("남의 서비스 정의가 있는 계정의 새 데이터 폴더 (T-1890)", () => {
  it(
    "C13·C15 첫 `gateway start` 는 서비스를 건드리지 않고 세션으로 뜨고, `gateway stop` 도 남의 잡을 내리지 않는다",
    async () => {
      const box = await sandboxes.make();
      const { env, log } = foreignService(box);

      const start = await spongeWith(box, { env }, "gateway", "start");
      expect(start.status, `${start.stderr}\n${bootLogTail(box)}`).toBe(0);
      expect(start.stderr).not.toContain("Gateway 시작에 실패했습니다");
      expect(start.stdout).toContain("세션 모드");
      // This folder's Gateway writes its own logs — the 12-06 failure left no logs folder at all.
      expect(fs.existsSync(path.join(box.dataDir, "logs"))).toBe(true);
      const pid = await expectServing(box);

      const stop = await spongeWith(box, { env }, "gateway", "stop");
      expect(stop.status, stop.stderr).toBe(0);
      expect(isAlive(pid)).toBe(false);
      expect(await canConnect(box.port)).toBe(false);

      // Run once more with nothing up: in service mode this is where `stop` boots out a loaded job with no process.
      const idleStop = await spongeWith(box, { env }, "gateway", "stop");
      expect(idleStop.status, idleStop.stderr).toBe(0);

      expect(serviceCalls(log)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("남의 서비스 정의는 install·uninstall 이 바꾸지 않는다 (T-1892)", () => {
  it(
    "E2E-1 `gateway install` 과 `gateway uninstall` 이 둘 다 1 로 끝나고 정의·서비스를 건드리지 않는다",
    async () => {
      const box = await sandboxes.make();
      const { env, log } = foreignService(box);
      const definition = process.platform === "linux" ? systemdUnitPath(box.home) : launchdPlistPath(box.home);
      const before = fs.readFileSync(definition, "utf-8");

      const install = await spongeWith(box, { env }, "gateway", "install");
      expect(install.status, install.stderr).toBe(1);
      expect(install.stderr).toContain("sponge gateway install --force");

      const uninstall = await spongeWith(box, { env }, "gateway", "uninstall");
      expect(uninstall.status, uninstall.stderr).toBe(1);
      expect(uninstall.stderr).toContain("sponge gateway uninstall --force");

      expect(fs.readFileSync(definition, "utf-8")).toBe(before);
      expect(serviceCalls(log)).toEqual([]);
      const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : "";
      expect(calls).not.toMatch(/bootout|bootstrap|enable|disable|daemon-reload|restart/);
    },
    TEST_TIMEOUT_MS,
  );
});
