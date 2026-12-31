/**
 * 임시 구역 → 커널 (명세 PM-23) — 해석기가 만든 스펙을 `sandbox-exec`에 그대로 넣어 셸의 실제 쓰기를 본다.
 * 실커널 케이스는 macOS 전용이다(다른 플랫폼에서는 건너뛴다 — 판정 층은 `test/app/security/temp-zone.test.ts`가 본다).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extendKernelForOnce, runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { seedInstructionFiles } from "../../../helpers/project-seed.js";


describeKernel("임시 구역 → 커널 (macOS, PM-23)", () => {
  let root: string;
  let data: string;
  let project: string;
  let zone: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-temp-zone-kernel-")));
    data = path.join(root, "home", ".sponge");
    project = path.join(data, "projects", "daily");
    zone = path.join(root, "zone");
    seedInstructionFiles(project);
    mkdirSync(zone, { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const kernelFor = (trust: InputTrust, tempZoneRoot: string | readonly string[]): KernelSandbox => (machineKernel(resolvePathBoundary({
      config: DEFAULT_SANDBOX_CONFIG,
      homeDir: path.join(root, "home"),
      spongeDataDir: data,
      trust,
      gatewayPort: null,
      mcpPort: null,
      guideDir: null,
      bundledSkillsDir: null,
      bypassOn: false,
      sessionKey: "project:daily:cli",
      projects: {
        projectDir: (name) => path.join(data, "projects", name),
        loadManifest: () => ({ ok: false, reason: "missing" }),
      },
      tempZoneRoots: typeof tempZoneRoot === "string" ? [tempZoneRoot] : tempZoneRoot,
    }).spec));

  const run = (kernel: KernelSandbox, command: string) =>
    runOneShot(kernel, command, { cwd: project, timeoutMs: 10_000, signal: new AbortController().signal });

  it("PM-23 K-1 소유자 — 구역 아래 파일을 만들고 다시 읽는다", async () => {
    const result = await run(kernelFor("live-owner", zone), `mkdir -p ${zone}/d && printf x > ${zone}/d/k1 && cat ${zone}/d/k1`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(path.join(zone, "d", "k1"), "utf8")).toBe("x");
  });

  it("PM-04 K-2 구역의 형제 경로 쓰기는 커널이 막는다", async () => {
    const sibling = `${zone}-sib`;
    mkdirSync(sibling);
    const result = await run(kernelFor("live-owner", zone), `printf x > ${sibling}/k2`);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(path.join(sibling, "k2"))).toBe(false);
  });

  it("PM-06 K-3 구역이 봉인(데이터 폴더)을 품는 환경 — 구역이 꺼져 구역 쓰기도 봉인 쓰기도 막힌다", async () => {
    const kernel = kernelFor("live-owner", root);
    const zoneWrite = await run(kernel, `printf x > ${zone}/k3`);
    const sealedWrite = await run(kernel, `printf x > ${data}/k3`);
    expect(zoneWrite.exitCode).not.toBe(0);
    expect(sealedWrite.exitCode).not.toBe(0);
    expect(existsSync(path.join(zone, "k3"))).toBe(false);
    expect(existsSync(path.join(data, "k3"))).toBe(false);
  });

  it("PM-16 K-4 제3자 입력 세션 — 구역 쓰기도 커널이 막는다", async () => {
    const result = await run(kernelFor("third-party", zone), `printf x > ${zone}/k4`);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(path.join(zone, "k4"))).toBe(false);
  });

  it("PM-23 K-5 예약 실행 — 구역 쓰기가 된다", async () => {
    const result = await run(kernelFor("deferred-owner", zone), `printf x > ${zone}/k5`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(path.join(zone, "k5"), "utf8")).toBe("x");
  });

  describe("두 번째 구역($TMPDIR)", () => {
    let zone2: string;
    beforeEach(() => {
      zone2 = path.join(root, "zone2");
      mkdirSync(zone2, { recursive: true });
    });

    it("PM-23 KZ-1 소유자 — 두 번째 구역 아래 파일을 만들고 다시 읽는다", async () => {
      const result = await run(kernelFor("live-owner", [zone, zone2]), `echo hi > ${zone2}/k.txt && cat ${zone2}/k.txt`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("hi");
      expect(existsSync(path.join(zone2, "k.txt"))).toBe(true);
    });

    it("PM-16 PM-23 KZ-2 제3자 입력 세션 — 두 번째 구역 쓰기도 막힌다", async () => {
      const result = await run(kernelFor("third-party", [zone, zone2]), `echo hi > ${zone2}/k.txt`);
      expect(result.exitCode).not.toBe(0);
      expect(existsSync(path.join(zone2, "k.txt"))).toBe(false);
    });

    it("PM-23 KZ-3 예약 실행 — 두 번째 구역 쓰기가 된다", async () => {
      const result = await run(kernelFor("deferred-owner", [zone, zone2]), `echo hi > ${zone2}/k.txt`);
      expect(result.exitCode).toBe(0);
      expect(existsSync(path.join(zone2, "k.txt"))).toBe(true);
    });
  });
});

/** 구역 안의 쓰기 거부 파일 하나 (T-2331) — 실제 캐시가 아니라 임시 폴더의 표지 파일로만 본다. */
describeKernel(
  "임시 구역의 개발 도구 캐시 → 커널 (macOS, T-2331)",
  () => {
    const sessions = [
      { name: "소유자", trust: "live-owner" },
      { name: "bypass", trust: "live-owner", bypassOn: true },
      { name: "예약 실행", trust: "deferred-owner" },
    ] as const;
    let f: SharedZoneFixture;
    let zone: string;
    let marker: string;
    beforeEach(() => {
      f = makeSharedZoneFixture();
      zone = path.join(f.tmp, "outer", "zone");
      marker = path.join(zone, "marker_db");
      mkdirSync(zone, { recursive: true });
      expect(marker.startsWith(realpathSync.native(tmpdir()))).toBe(true);
    });
    afterEach(() => f.cleanup());

    const run = (session: (typeof sessions)[number], command: string) => {
      const { spec } = f.boundary({ ...session, tempZoneRoots: [zone], developerCacheFile: marker });
      return runOneShot(machineKernel(spec), command, { cwd: f.projectDir, timeoutMs: 10_000, signal: new AbortController().signal });
    };

    for (const session of sessions) {
      it(`PM-23 CK-1 ${session.name} — 덮어쓰기·삭제·바꿔치기·글자 크기만 다른 이름이 모두 막히고 내용이 남는다`, async () => {
        writeFileSync(marker, "orig");
        for (const command of [
          `printf x > ${marker}`,
          `rm -f ${marker}`,
          `printf x > ${zone}/other && mv -f ${zone}/other ${marker}`,
          `printf x > ${zone}/MARKER_DB`,
        ]) {
          expect((await run(session, command)).exitCode, command).not.toBe(0);
          expect(readFileSync(marker, "utf8"), command).toBe("orig");
        }
      });

      it(`PM-23 CK-2 ${session.name} — 옆 파일은 만들고 고치고 지우며, 표지 파일은 읽힌다`, async () => {
        writeFileSync(marker, "orig");
        const result = await run(session, `cd ${zone} && printf a > marker_db-1 && printf b >> marker_db-1 && rm marker_db-1 && cat ${marker}`);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("orig");
      });

      it(`PM-23 CK-3 ${session.name} — 파일이 아직 없어도 만들지 못하고, 품은 폴더는 옮기지 못한다`, async () => {
        for (const name of ["marker_db", "MARKER_DB"]) {
          expect((await run(session, `printf x > ${zone}/${name}`)).exitCode, name).not.toBe(0);
        }
        expect(existsSync(marker)).toBe(false);
        for (const folder of [zone, path.dirname(zone)]) {
          expect((await run(session, `mv ${folder} ${folder}-moved`)).exitCode, folder).not.toBe(0);
          expect(existsSync(zone)).toBe(true);
        }
      });
    }
  },
  { only: "macos-seatbelt" },
);

/**
 * 구역 폴더 자체의 삭제·이동 (T-077, 명세 PM-04·PM-23·PM-07) — macOS Seatbelt 전용. 쓰기 루트는 bwrap 에서 bind mount
 * 지점이라 다른 길로 막힐 것으로 보지만 실측 전이라 이 블록은 Seatbelt 에서만 돈다. 구역 루트는 `mkdtemp` 로 만든 가짜
 * 폴더다 — 실제 `$TMPDIR` 은 건드리지 않는다.
 */
describeKernel(
  "임시 구역 폴더 자체 → 커널 (macOS, T-077)",
  () => {
    let root: string;
    let data: string;
    let project: string;
    let zone: string;
    let elsewhere: string;

    beforeEach(() => {
      root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-temp-zone-root-")));
      data = path.join(root, "home", ".sponge");
      project = path.join(data, "projects", "daily");
      zone = path.join(root, "zone");
      elsewhere = path.join(root, "elsewhere");
      seedInstructionFiles(project);
      mkdirSync(zone, { recursive: true });
      mkdirSync(elsewhere, { recursive: true });
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    // `elsewhere` is a second zone root, so a move of `zone` has a writable place to land in.
    const kernel = (): KernelSandbox =>
      machineKernel(
        resolvePathBoundary({
          config: DEFAULT_SANDBOX_CONFIG,
          homeDir: path.join(root, "home"),
          spongeDataDir: data,
          trust: "live-owner",
          gatewayPort: null,
          mcpPort: null,
          guideDir: null,
          bundledSkillsDir: null,
          bypassOn: false,
          sessionKey: "project:daily:cli",
          projects: {
            projectDir: (name) => path.join(data, "projects", name),
            loadManifest: () => ({ ok: false, reason: "missing" }),
          },
          tempZoneRoots: [zone, elsewhere],
        }).spec,
      );
    const run = (k: KernelSandbox, command: string) =>
      runOneShot(k, command, { cwd: project, timeoutMs: 10_000, signal: new AbortController().signal });

    it("PM-04 PM-23 K-6 변수로 가린 구역 폴더 자체의 삭제·이동은 커널이 막고 폴더가 남는다", async () => {
      const k = kernel();
      const removed = await run(k, `d=${zone}; rm -rf "$d"`);
      expect(removed.exitCode).not.toBe(0);
      expect(existsSync(zone)).toBe(true);
      const moved = await run(k, `d=${zone}; mv "$d" ${elsewhere}/moved`);
      expect(moved.exitCode).not.toBe(0);
      expect(existsSync(zone)).toBe(true);
      expect(existsSync(path.join(elsewhere, "moved"))).toBe(false);
    });

    it("PM-23 K-7 같은 커널에서 구역 안의 파일·폴더 생성·삭제·이동은 된다", async () => {
      const result = await run(
        kernel(),
        `cd ${zone} && printf x > f && rm f && mkdir sub && rmdir sub && printf y > a && mv a b && mkdir -p t/u && rm -rf t`,
      );
      expect(result.exitCode).toBe(0);
      expect(readFileSync(path.join(zone, "b"), "utf8")).toBe("y");
      expect(existsSync(path.join(zone, "t"))).toBe(false);
    });

    it("PM-07 PM-23 K-G1 한 번 승인한 구역 폴더 삭제는 그 명령에서만 되고 다음 명령에서는 다시 막힌다", async () => {
      const k = kernel();
      const once = await run(extendKernelForOnce(k, [zone]), `rm -rf ${zone}`);
      expect(once.exitCode).toBe(0);
      expect(existsSync(zone)).toBe(false);
      mkdirSync(zone);
      const next = await run(k, `d=${zone}; rm -rf "$d"`);
      expect(next.exitCode).not.toBe(0);
      expect(existsSync(zone)).toBe(true);
    });
  },
  { only: "macos-seatbelt" },
);
