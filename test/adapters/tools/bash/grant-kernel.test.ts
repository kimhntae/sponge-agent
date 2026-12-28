/**
 * grant → 커널 반영 — project-fs-boundary Phase B §5 (h) T-B71·T-B72·T-B74·T-B77·T-B78 (D-B7, 명세 PM-07).
 *
 * T-B78이 S3(승인했는데 커널이 막음)의 직접 회귀다: 세션 grant가 **영속 셸**에 실제로 걸리고, 해제하면 셸이 다시 떠서
 * 커널이 다시 막는다. 실커널 케이스는 macOS(`sandbox-exec`) 전용.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { kernelFingerprint } from "../../../../src/adapters/tools/bash/persistent-shell.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { extendKernelForOnce, runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { describeKernel, kernelRefusal, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";

/**
 * bypass 변형은 Linux 에서 빠진다 — bubblewrap 은 bypass 의 위치 무관 규칙을 낼 수 없어 셸 자체를 거부한다
 * (T-026 D7, 거부 문구는 spawn-sandboxed·persistent-registry 테스트가 본다).
 */
function withBypass<T extends object>(cases: T[]): T[] {
  return machineBackend() === "linux-bwrap" ? cases.filter((c) => !("bypassOn" in c && c.bypassOn === true)) : cases;
}

/** 이 기계의 백엔드로 만든 커널 — 실커널 describe 안에서만 부른다. */
const kernel = (writePaths: string[], denyOutboundPort: number | null = null): KernelSandbox =>
  machineKernel(makeSandboxSpec({ writePaths, denyOutboundPorts: denyOutboundPort === null ? [] : [denyOutboundPort] }));
/** 지문 테스트용 — 커널이 없는 기계에서도 도는 순수 값(백엔드는 지문에 영향만 준다). */
const fingerprintKernel = (writePaths: string[], denyOutboundPort: number | null = null): KernelSandbox => ({
  backend: "macos-seatbelt",
  spec: makeSandboxSpec({ writePaths, denyOutboundPorts: denyOutboundPort === null ? [] : [denyOutboundPort] }),
});

describe("kernelFingerprint", () => {
  it("T-B71 축 안의 순서만 다르면 같은 지문", () => {
    expect(kernelFingerprint(fingerprintKernel(["/a", "/b"]))).toBe(kernelFingerprint(fingerprintKernel(["/b", "/a"])));
  });

  it("T-B72 쓰기 목록이 늘면 다른 지문", () => {
    expect(kernelFingerprint(fingerprintKernel(["/a"]))).not.toBe(kernelFingerprint(fingerprintKernel(["/a", "/o"])));
  });

  it("PM-14 denyOutboundPort가 바뀌면 다른 지문 — 게이트웨이 포트 변경 시 셸 재생성", () => {
    expect(kernelFingerprint(fingerprintKernel(["/a"], 4317))).not.toBe(kernelFingerprint(fingerprintKernel(["/a"], 4318)));
    expect(kernelFingerprint(fingerprintKernel(["/a"], null))).not.toBe(kernelFingerprint(fingerprintKernel(["/a"], 4317)));
    expect(kernelFingerprint(fingerprintKernel(["/a"], 4317))).toBe(kernelFingerprint(fingerprintKernel(["/a"], 4317)));
  });

  it("PM-27 R-1 포트 목록 지문 — 비면 null, 하나면 그 숫자(옛 지문과 같다), 조종 포트가 붙으면 다른 지문", () => {
    const withPorts = (ports: number[]): KernelSandbox => ({ backend: "macos-seatbelt", spec: makeSandboxSpec({ writePaths: ["/a"], denyOutboundPorts: ports }) });
    expect(kernelFingerprint(withPorts([])).split("\u0001")).toContain("null");
    expect(kernelFingerprint(withPorts([4317])).split("\u0001")).toContain("4317");
    expect(kernelFingerprint(withPorts([4317, 51001]))).not.toBe(kernelFingerprint(withPorts([4317])));
  });

  it("T-1753 CR-F1~F3 핵심 경로 뿌리가 다르면 다른 지문, 순서만 다르면 같은 지문, 비면 꼬리표가 없다", () => {
    const withRoots = (roots: string[]): KernelSandbox => ({
      backend: "macos-seatbelt",
      spec: makeSandboxSpec({ writePaths: ["/a"], denyUnlinkRoots: roots }),
    });
    expect(kernelFingerprint(withRoots(["/"]))).not.toBe(kernelFingerprint(withRoots(["/", "/h"])));
    expect(kernelFingerprint(withRoots(["/", "/h"]))).toBe(kernelFingerprint(withRoots(["/h", "/"])));
    expect(kernelFingerprint(withRoots([]))).not.toContain("critical:");
    expect(kernelFingerprint(withRoots([]))).toBe(kernelFingerprint(fingerprintKernel(["/a"])));
  });

  it("SH-4 같은 경계라도 백엔드가 다르면 다른 지문", () => {
    const seatbelt = fingerprintKernel(["/a"]);
    const linux: KernelSandbox = {
      backend: "linux-bwrap",
      tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" },
      launchFilesDir: "/unused",
      spec: seatbelt.spec,
    };
    expect(kernelFingerprint(linux)).not.toBe(kernelFingerprint(seatbelt));
  });
});

describeKernel("grant → 커널 (macOS)", () => {
  let root: string;
  let home: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-grant-kernel-")));
    home = path.join(root, "home");
    outside = path.join(root, "outside");
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("T-B71·T-B72 manager: 같은 경계면 셸 재사용, 경계가 바뀌면 재생성 + 재시작 표시(경로 없는 로그)", async () => {
    const logger = new InMemoryStructuredLogger();
    const manager = new PersistentShellManager({ workingDir: home, logger });
    try {
      const a = manager.getOrCreate("s", { workingDir: home, kernel: kernel([home]) });
      expect(manager.getOrCreate("s", { workingDir: home, kernel: kernel([home]) })).toBe(a);
      expect(manager.consumeBoundaryRestart("s")).toBe(false);
      const b = manager.getOrCreate("s", { workingDir: home, kernel: kernel([home, outside]) });
      expect(b).not.toBe(a);
      expect(manager.consumeBoundaryRestart("s")).toBe(true);
      expect(manager.consumeBoundaryRestart("s")).toBe(false);
      const recreated = logger.snapshot().filter((e) => e.event === "bash.shell.recreated");
      expect(recreated).toMatchObject([{ reason: "boundary_changed" }]);
      expect(JSON.stringify(recreated)).not.toContain(outside);
    } finally {
      await manager.disposeAll();
    }
  });

  it("T-B77 한 번 승인: 확장 프로파일은 그 경로를 쓰고, 기본 프로파일은 막는다", async () => {
    const target = path.join(outside, "y");
    // Linux 는 없는 밖 대상에 단일 경로 승인을 내지 않는다(T-026 D11) — 승인될 수 있는 모양(있는 파일)으로 본다.
    if (machineBackend() === "linux-bwrap") writeFileSync(target, "");
    const signal = new AbortController().signal;
    const base = kernel([home]);
    const denied = await runOneShot(base, `echo hi > ${target}`, { cwd: home, timeoutMs: 10_000, signal });
    expect(denied.exitCode).not.toBe(0);
    expect(denied.stderr).toMatch(kernelRefusal());
    const allowed = await runOneShot(extendKernelForOnce(base, [target]), `echo hi > ${target}`, {
      cwd: home,
      timeoutMs: 10_000,
      signal,
    });
    expect(allowed.exitCode).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("hi\n");
  });

  it("T-B74·T-B78 세션 grant가 영속 셸 커널에 걸리고, 형제는 닫혀 있으며, 해제하면 다시 막힌다 (S3 회귀)", async () => {
    const manager = new PersistentShellManager({ workingDir: home });
    // grant 상태를 게터가 읽는다 — session-executor의 `getSessionKernel`과 같은 모양.
    let grants: string[] = [];
    const x = path.join(outside, "x");
    // Linux 는 없는 밖 대상에 단일 경로 승인을 내지 않는다(T-026 D11) — 승인될 수 있는 모양(있는 파일)으로 본다.
    if (machineBackend() === "linux-bwrap") writeFileSync(x, "");
    const registry = new CompositeToolRegistry([createBashTool({
      manager,
      // 이탈도 승인하는 게이트 — 게이트가 묻지 않으므로 커널이 1선이다. 커널 반영만 본다.
      permissionGate: allowAllGate(),
      workingDir: home,
      sessionKey: "project:daily:cli",
      getSessionKernel: () => kernel([home, ...grants]),
    })]);
    const run = async (command: string) =>
      String(await registry.executeTool("bash", { command }, new AbortController().signal));
    try {
      expect(await run(`echo hi > ${x}`)).toMatch(kernelRefusal());
      grants = [x];
      const granted = await run(`echo hi > ${x}`);
      expect(granted).toContain("shell restarted");
      expect(granted).toContain("exit code: 0");
      expect(await run(`echo hi > ${path.join(outside, "y")}`)).toMatch(kernelRefusal());
      grants = [];
      const revoked = await run(`echo again > ${x}`);
      expect(revoked).toContain("shell restarted");
      expect(revoked).toMatch(kernelRefusal());
    } finally {
      await manager.disposeAll();
    }
  }, 60_000);
});

/**
 * `/proc` grant 와 실제 bubblewrap — run 20261103_t316-proc-self §5 K1·K2 (T-316 F-1, 명세 PM-07).
 * 셸은 `--proc /proc` 으로 자기 procfs 를 받는다. 저장된 `/proc/<pid>` 쓰기 grant 가 셸 바인드에 들어가면 bwrap 이
 * `Can't mkdir` 으로 뜨지 못해 그 세션의 bash 전체가 멈췄다. 경계는 실제 해석기(`makeSharedZoneFixture`)가 짓는다.
 */
describeKernel(
  "/proc grant → 커널 (Linux bwrap, T-316)",
  () => {
    let f: SharedZoneFixture;
    beforeEach(() => {
      f = makeSharedZoneFixture();
    });
    afterEach(() => f.cleanup());

    /** 세션 grant 로 지은 경계를 영속 셸에 걸고 명령 하나를 돌린다 — session-executor 의 `getSessionKernel` 과 같은 모양. */
    async function runPersistent(sessionGrants: Parameters<SharedZoneFixture["boundary"]>[0], command: string) {
      const boundary = f.boundary(sessionGrants);
      const manager = new PersistentShellManager({ workingDir: f.projectDir });
      const registry = new CompositeToolRegistry([createBashTool({
        manager,
        permissionGate: allowAllGate(),
        workingDir: f.projectDir,
        sessionKey: f.sessionKey,
        getSessionKernel: () => machineKernel(boundary.spec),
      })]);
      try {
        return { boundary, output: String(await registry.executeTool("bash", { command }, new AbortController().signal)) };
      } finally {
        await manager.disposeAll();
      }
    }

    it("PM-07 K1 저장된 /proc 쓰기 grant 가 있어도 셸이 뜬다", async () => {
      // 옛 저장 형태 — Gateway 가 `/proc/self` 를 자기 pid 로 풀어 기록한 쓰기 grant.
      const stalePid = `/proc/${process.pid}`;
      const { boundary, output } = await runPersistent({ sessionGrants: [{ path: stalePid, mode: "write" }] }, "echo ok");
      // 전제: 해석기는 이 grant 를 셸 스펙의 쓰기 경로로 넘긴다 — 빼는 것은 bwrap 계획이다(D3).
      expect(boundary.spec.writePaths).toContain(stalePid);
      expect(output).not.toMatch(/Can't mkdir/);
      expect(output).toMatch(/^ok$/m);
      expect(output).not.toMatch(/exit code: [1-9]/);
    }, 30_000);

    it("PM-07 K2 bash /proc/self 읽기 승인 후 같은 명령이 실제로 성공한다", async () => {
      const { boundary, output } = await runPersistent(
        { sessionGrants: [{ path: "/proc/self/status", mode: "read" }] },
        "cat /proc/self/status",
      );
      expect(boundary.grants.readGrants).toContain("/proc/self/status");
      expect(output).not.toMatch(/Can't mkdir|No such file or directory|Permission denied/);
      expect(output).toContain("CapEff:\t0000000000000000");
      // 셸 네임스페이스의 pid — Gateway 의 pid 가 아니다.
      const pid = /^Pid:\s+(\d+)$/m.exec(output)?.[1];
      expect(pid).toBeDefined();
      expect(pid).not.toBe(String(process.pid));
    }, 30_000);
  },
  { only: "linux-bwrap" },
);

/**
 * 공용 구역(명세 PM-18·PM-19) — 해석기가 낸 스펙을 실제 `sandbox-exec`에 걸어 본다. 관문은 명령에 적힌 경로만
 * 보므로, 경로를 숨긴 명령을 막는 것은 여기(커널)다. macOS 전용.
 */
describeKernel("공용 구역 — 커널 (macOS, PM-18·PM-19)", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const run = (options: Parameters<SharedZoneFixture["boundary"]>[0], command: string) =>
    runOneShot(machineKernel(f.boundary(options).spec), command, {
      cwd: f.projectDir,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

  it("PM-19 C-36 공용 구역만 있고 자기 공유 폴더가 없을 때 — 셸이 폴더를 만들고 파일을 쓴다 (R-9·R-14)", async () => {
    expect(existsSync(f.sharedDir)).toBe(true);
    expect(existsSync(f.ownShared)).toBe(false);
    const target = path.join(f.ownShared, "out", "a.md");
    const result = await run({}, `mkdir -p ${path.dirname(target)} && echo x > ${target}`);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("x\n");
  });

  it.each(["live-owner", "deferred-owner"] as const)(
    "PM-19 C-79 %s — 데이터 폴더 자신은 stat되고, 절대경로 mkdir -p로 자기 공유 폴더가 만들어진다 (R-22)",
    async (trust) => {
      expect((await run({ trust }, `stat ${f.dataDir}`)).exitCode).toBe(0);
      const target = path.join(f.ownShared, "out", "a.md");
      const made = await run({ trust }, `mkdir -p ${path.dirname(target)} && echo x > ${target}`);
      expect(made.stderr).toBe("");
      expect(made.exitCode).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("x\n");
    },
  );

  it.each(withBypass([{ bypassOn: false }, { bypassOn: true }]))(
    "PM-06 PM-10 C-80 C-83 %j — stat이 열린 것은 데이터 폴더와 projects/ 자신뿐이다. 목록·하위 stat·내용은 닫혀 있다 (R-21·R-23·T-7·T-1168)",
    async (options) => {
      // 현재 프로젝트까지 가는 길의 폴더(`projects/`)는 도구가 lstat 으로 지나가야 해서 stat 이 열려 있다 — 두 백엔드 모두
      // (macOS 는 T-1168 부터). 그 폴더의 목록은 닫혀 있고 다른 프로젝트의 이름·내용은 닿지 않는다 — PM-10 은 같다.
      const linux = machineBackend() === "linux-bwrap";
      expect((await run(options, `stat ${path.join(f.dataDir, "projects")}`)).exitCode).toBe(0);
      const commands = [
        `ls ${f.dataDir}`,
        `ls -la ${f.dataDir}`,
        `find ${f.dataDir} -maxdepth 1`,
        `ls ${path.join(f.dataDir, "projects")}`,
        `stat ${f.otherHome}`,
        `stat ${path.join(f.dataDir, "state")}`,
        `stat ${f.stateFile}`,
        `cat ${f.otherHomeFile}`,
        // 쓰기 루트를 품지 않은 거부 루트(자격증명)는 stat도 닫혀 있다
        // (Linux 는 통과 전용 폴더로 덮어 stat 은 되고 목록이 닫힌다 — 폴더가 있다는 사실은 `ls ~` 로 원래 보인다)
        linux ? `ls ${path.join(f.homeDir, ".ssh")}` : `stat ${path.join(f.homeDir, ".ssh")}`,
      ];
      mkdirSync(path.join(f.homeDir, ".ssh"), { recursive: true });
      for (const command of commands) {
        const result = await run(options, command);
        expect(result.exitCode, command).not.toBe(0);
        expect(result.stdout, command).not.toMatch(/news|state|projects/);
      }
      // 같은 프로파일에서 절대경로 mkdir -p는 된다 — bypass에서도 (C-83)
      const made = await run(options, `mkdir -p ${path.join(f.ownShared, "out")}`);
      expect(made.exitCode).toBe(0);
      expect(existsSync(path.join(f.ownShared, "out"))).toBe(true);
    },
  );

  it.each(withBypass([{ bypassOn: false }, { bypassOn: true }]))(
    "PM-02 PM-10 C-82 %j — 집으로 가는 절대·상대 경로가 되고, 옆 프로젝트의 이름·내용과 state/ 는 닫혀 있다 (T-10·T-1168)",
    async (options) => {
      // 예전(macOS) 한계 — projects/ stat 이 닫혀 집의 절대경로 mkdir -p 와 ../../shared 형태가 실패하던 것 — 가 풀렸다.
      // Linux 는 처음부터 이 모양이다(길의 폴더는 통과용, 목록은 닫힘).
      expect((await run(options, `/bin/mkdir -p ${path.join(f.projectDir, "a", "b")}`)).exitCode).toBe(0);
      expect(existsSync(path.join(f.projectDir, "a", "b"))).toBe(true);
      expect((await run(options, `mkdir -p ../../shared/daily/out`)).exitCode).toBe(0);
      expect((await run(options, `mkdir -p c/d`)).exitCode).toBe(0);
      for (const command of [
        `stat ${f.otherHome}`,
        `ls ${f.otherHome}`,
        `cat ${f.otherHomeFile}`,
        `stat ${path.join(f.dataDir, "state")}`,
        `ls ${path.join(f.dataDir, "projects")}`,
      ]) {
        const result = await run(options, command);
        expect(result.exitCode, command).not.toBe(0);
        expect(result.stdout, command).not.toMatch(/news|memory/);
      }
    },
  );

  /** 기계에 있는 도구만 돌린다 — 없으면 그 케이스를 건너뛴다(가짜 통과 없음). */
  const toolOnPath = (name: string): boolean =>
    (process.env.PATH ?? "").split(path.delimiter).some((dir) => dir.length > 0 && existsSync(path.join(dir, name)));
  const homeTools = [
    { tool: "git", command: "git init -q && git config user.email t@t && git status --short" },
    { tool: "pnpm", command: "pnpm -v" },
    { tool: "python3", command: "python3 -m venv .venv && .venv/bin/python -c 1" },
  ];

  for (const options of withBypass([{ bypassOn: false }, { bypassOn: true }])) {
    for (const { tool, command } of homeTools) {
      const title = `PM-02 C-92 ${JSON.stringify(options)} 집에서 ${tool} 이 상위 폴더 lstat 에 막히지 않는다 (T-1168)`;
      it.skipIf(!toolOnPath(tool))(title + (toolOnPath(tool) ? "" : " — 도구 없음"), async () => {
        const result = await runOneShot(machineKernel(f.boundary(options).spec), command, {
          cwd: f.projectDir,
          timeoutMs: 60_000,
          signal: new AbortController().signal,
        });
        expect(result.stderr).not.toMatch(/Operation not permitted/);
        expect(result.exitCode, result.stderr).toBe(0);
      }, 90_000);
    }
  }

  it.each(withBypass([{ bypassOn: false }, { bypassOn: true }]))(
    "PM-19 C-93 %j — 절대경로로 자기 공유 폴더에는 쓰고, 남의 공유 폴더에는 못 쓴다 (T-1168 회귀)",
    async (options) => {
      const own = await run(options, `mkdir -p ${f.ownShared} && date > ${path.join(f.ownShared, "x.md")}`);
      expect(own.exitCode, own.stderr).toBe(0);
      const other = await run(options, `date > ${path.join(f.otherShared, "x.md")}`);
      expect(other.exitCode).not.toBe(0);
    },
  );

  it("PM-19 C-36 예약 실행의 스펙에서도 같은 명령이 성공한다 — 승인된 스킬 명령이 타는 커널이다", async () => {
    const target = path.join(f.ownShared, "report.md");
    const result = await run({ trust: "deferred-owner" }, `mkdir -p ${f.ownShared} && echo x > ${target}`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("x\n");
  });

  it.each(withBypass([{ bypassOn: false }, { bypassOn: true }]))(
    "PM-19 PM-14 C-37 %j — 다른 공유 폴더·공용 구역 바로 아래·사용자 스킬·심링크 경유 쓰기가 커널에서 막힌다 (R-8·T-2)",
    async (options) => {
      mkdirSync(f.ownShared, { recursive: true });
      symlinkSync(f.otherShared, path.join(f.ownShared, "link"));
      const targets = [
        path.join(f.otherShared, "x"),
        path.join(f.sharedDir, "x"),
        path.join(f.userSkillsDir, "y"),
        path.join(f.ownShared, "link", "x"),
      ];
      for (const target of targets) {
        const result = await run(options, `touch ${target}`);
        expect(result.exitCode, target).not.toBe(0);
        expect(result.stderr, target).toMatch(kernelRefusal());
        expect(existsSync(target), target).toBe(false);
      }
      // 심링크가 가리키는 다른 프로젝트의 공유 폴더에도 파일이 생기지 않았다.
      expect(existsSync(path.join(f.otherShared, "x"))).toBe(false);
      // 자기 공유 폴더는 같은 프로파일에서 쓰인다.
      const own = path.join(f.ownShared, "ok.md");
      expect((await run(options, `echo x > ${own}`)).exitCode).toBe(0);
      expect(readFileSync(own, "utf8")).toBe("x\n");
    },
  );

  it.each(withBypass([{ bypassOn: false }, { bypassOn: true }]))("PM-18 C-37 %j — 다른 프로젝트의 공유 폴더는 읽히고, 그 집은 읽히지 않는다", async (options) => {
    writeFileSync(f.otherSharedFile, "shared-by-news\n");
    const shared = await run(options, `cat ${f.otherSharedFile}`);
    expect(shared.exitCode).toBe(0);
    expect(shared.stdout).toContain("shared-by-news");
    const home = await run(options, `cat ${f.otherHomeFile}`);
    expect(home.exitCode).not.toBe(0);
    expect(home.stderr).toMatch(kernelRefusal());
  });

  it("PM-18 PM-16 C-37 제3자 입력 세션의 스펙 — 공용 구역 읽기도 자기 공유 폴더 쓰기도 커널에서 막히고, 사용자 스킬은 읽힌다", async () => {
    const options = { trust: "third-party" as const };
    const read = await run(options, `cat ${f.otherSharedFile}`);
    expect(read.exitCode).not.toBe(0);
    expect(read.stderr).toMatch(kernelRefusal());
    const write = await run(options, `mkdir -p ${f.ownShared} && touch ${path.join(f.ownShared, "x")}`);
    expect(write.exitCode).not.toBe(0);
    expect(existsSync(f.ownShared)).toBe(false);
    expect((await run(options, `cat ${f.userSkillMd}`)).exitCode).toBe(0);
  });
});

/**
 * 사용자 프로필 파일(`shared/USER.md`) — 해석기가 낸 스펙을 실제 `sandbox-exec` 에 걸어 본다
 * (명세 PM-20, run 20261013_agent-harness-6-user-profile §5 UP-96~99). 관문은 명령에 적힌 경로만 보므로
 * 변수·인터프리터·링크로 숨긴 쓰기를 막는 것은 여기(커널)다. macOS 전용.
 */
describeKernel("사용자 프로필 — 커널 (macOS, PM-20)", () => {
  const BODY = "# User\n\n- Name: 태\n";
  let f: SharedZoneFixture;
  let profileFile: string;
  beforeEach(() => {
    f = makeSharedZoneFixture();
    profileFile = path.join(f.sharedDir, "USER.md");
    writeFileSync(profileFile, BODY);
    writeFileSync(path.join(f.projectDir, "other.md"), "OTHER\n");
  });
  afterEach(() => f.cleanup());

  const run = (options: Parameters<SharedZoneFixture["boundary"]>[0], command: string) =>
    runOneShot(machineKernel(f.boundary(options).spec), command, {
      cwd: f.projectDir,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });

  const writes = (target: string): string[] => [
    `echo x >> ${target}`,
    `echo x > ${target}`,
    `rm ${target}`,
    `mv other.md ${target}`,
    `cp other.md ${target}`,
    `${process.execPath} -e 'require("fs").writeFileSync(process.argv[1], "x")' ${target}`,
    // 경로를 변수에 숨겨도 같다.
    `T=${path.dirname(target)}; echo x > "$T/USER.md"`,
  ];

  it.each(withBypass([{ bypassOn: false }, { bypassOn: true }, { trust: "deferred-owner" as const }]))(
    "PM-20 UP-96 %j — 셸의 쓰기·삭제·이동·복사·인터프리터 쓰기가 전부 실패하고 파일이 그대로다",
    async (options) => {
      for (const command of writes(profileFile)) {
        const result = await run(options, command);
        expect(result.exitCode, command).not.toBe(0);
        expect(readFileSync(profileFile, "utf8"), command).toBe(BODY);
      }
      // 옮길 뻔한 파일도 제자리에 있다.
      expect(readFileSync(path.join(f.projectDir, "other.md"), "utf8")).toBe("OTHER\n");
    },
  );

  it("PM-20 UP-97 자기 공유 폴더 안에 프로필을 가리키는 심볼릭 링크를 만들어 그 링크로 써도 실패한다", async () => {
    mkdirSync(f.ownShared, { recursive: true });
    const link = path.join(f.ownShared, "link.md");
    symlinkSync(profileFile, link);
    for (const options of withBypass([{}, { bypassOn: true }])) {
      for (const command of [`echo x > ${link}`, `echo x >> ${link}`, `cp other.md ${link}`]) {
        const result = await run(options, command);
        expect(result.exitCode, command).not.toBe(0);
        expect(readFileSync(profileFile, "utf8"), command).toBe(BODY);
      }
    }
    // 셸이 직접 만든 링크로도 같다.
    const made = await run({}, `ln -s ${profileFile} ${path.join(f.ownShared, "made.md")} && echo x > ${path.join(f.ownShared, "made.md")}`);
    expect(made.exitCode).not.toBe(0);
    expect(readFileSync(profileFile, "utf8")).toBe(BODY);
  });

  it("PM-20 UP-98 프로필을 자기 공유 폴더로 옮기거나 공용 구역 폴더의 이름을 바꿀 수 없다", async () => {
    mkdirSync(f.ownShared, { recursive: true });
    for (const options of withBypass([{}, { bypassOn: true }])) {
      const moved = await run(options, `mv ${profileFile} ${path.join(f.ownShared, "x.md")}`);
      expect(moved.exitCode).not.toBe(0);
      const renamed = await run(options, `mv ${f.sharedDir} ${f.sharedDir}-renamed`);
      expect(renamed.exitCode).not.toBe(0);
      expect(existsSync(profileFile)).toBe(true);
      expect(readFileSync(profileFile, "utf8")).toBe(BODY);
      // Linux 의 mv 는 마운트 경계를 넘어 rename 이 EXDEV 라 "복사 후 원본 삭제"로 간다 — 삭제가 막혀 프로필은 남고
      // 읽기가 허용된 소유자 세션의 사본만 생긴다(프로필이 바뀐 것은 아니다, PM-20).
      if (machineBackend() !== "linux-bwrap") expect(existsSync(path.join(f.ownShared, "x.md"))).toBe(false);
      expect(existsSync(`${f.sharedDir}-renamed`)).toBe(false);
    }
  });

  it("PM-18 PM-19 PM-25 UP-99 소유자는 읽고, 예약 실행은 프로필을 읽지 못하며, 자기 공유 폴더 쓰기는 둘 다 된다", async () => {
    for (const trust of ["live-owner", "deferred-owner"] as const) {
      const read = await run({ trust }, `cat ${profileFile}`);
      if (trust === "live-owner") {
        expect(read.exitCode, trust).toBe(0);
        expect(read.stdout).toContain("- Name: 태");
      } else {
        // 예약 실행은 사용자 프로필을 받지 않는다 (PM-25, 2026-10-17 개정).
        expect(read.exitCode, trust).not.toBe(0);
        expect(read.stdout).not.toContain("- Name: 태");
      }
      const target = path.join(f.ownShared, "out", `${trust}.md`);
      const wrote = await run({ trust }, `mkdir -p ${path.dirname(target)} && echo x > ${target}`);
      expect(wrote.exitCode, trust).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("x\n");
    }
    // 제3자 입력 세션의 프로파일에서는 읽기도 닫혀 있다.
    expect((await run({ trust: "third-party" }, `cat ${profileFile}`)).exitCode).not.toBe(0);
  });
});

/** 관문이 묻지 않고 허용하는 다른 철자의 쓰기가 커널에서도 되는가 (T-2347). 격리 홈의 표지 파일만 쓴다. */
describeKernel(
  "글자 크기만 다른 이름의 승인 → 커널 (macOS, T-2347)",
  () => {
    let f: SharedZoneFixture;
    beforeEach(() => {
      f = makeSharedZoneFixture();
    });
    afterEach(() => f.cleanup());

    it("PM-07 PM-14 K-1 승인한 지속성 파일만 다른 철자로도 써진다", async () => {
      const [approved, other] = [path.join(f.homeDir, ".zshrc"), path.join(f.homeDir, ".ZSHRC")];
      const unapproved = path.join(f.homeDir, ".BASHRC");
      expect(existsSync(path.join(path.dirname(f.homeDir), path.basename(f.homeDir).toUpperCase())), "글자 크기를 가리지 않는 볼륨").toBe(true);
      const run = (granted: boolean, target: string) =>
        runOneShot(
          machineKernel(f.boundary({ bypassOn: true, sessionGrants: granted ? [{ path: approved, mode: "write" }] : [] }).spec),
          `echo hi > ${target}`,
          { cwd: f.projectDir, timeoutMs: 10_000, signal: new AbortController().signal },
        );
      const refused = await run(false, other);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toMatch(kernelRefusal());
      expect(existsSync(other)).toBe(false);
      expect((await run(true, unapproved)).exitCode).not.toBe(0);
      expect(existsSync(unapproved)).toBe(false);
      expect((await run(true, other)).exitCode).toBe(0);
      expect(readFileSync(other, "utf8")).toBe("hi\n");
    }, 30_000);
  },
  { only: "macos-seatbelt" },
);
