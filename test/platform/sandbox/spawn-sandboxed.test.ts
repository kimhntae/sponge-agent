import { describe, expect, it, afterAll, afterEach, beforeAll } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
  chmodSync,
  existsSync,
  statSync,
  realpathSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  SandboxRefusedError,
  SandboxStartError,
  spawnSandboxed,
  type SandboxedProcess,
} from "../../../src/platform/sandbox/spawn-sandboxed.js";
import { wrapShellSpawn } from "../../../src/core/security/sandbox-wrap.js";
import type { KernelSandbox, SandboxSpec } from "../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { describeKernel, hostNonLoopbackIPv4, machineKernel } from "../../helpers/kernel-backend.js";
import { makeLogger } from "../../helpers/logger.js";

type Run = { stdout: string; stderr: string; code: number | null };

function collect(child: ChildProcess): Promise<Run> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.once("close", (code) => resolve({ stdout, stderr, code }));
  });
}

/** 시작된 프로세스 — 시작에 실패하면 던진다. */
async function startedChild(proc: SandboxedProcess): Promise<ChildProcess> {
  const started = await proc.started;
  if (!started.ok) throw started.error;
  return started.child;
}

async function run(kernel: KernelSandbox, command: string, cwd: string): Promise<Run & { proc: SandboxedProcess }> {
  const started = spawnSandboxed(kernel, ["/bin/bash", "-c", command], { cwd, env: process.env, stdin: "ignore" });
  if (!started.ok) throw started.error;
  return { ...(await collect(await startedChild(started.process))), proc: started.process };
}

describe("platform/sandbox/spawn-sandboxed — Seatbelt", () => {
  it("SP-1 Seatbelt 커널은 지금의 wrapShellSpawn argv 그대로 띄우고 ready 가 즉시 Ok", async () => {
    const spec = makeSandboxSpec();
    const kernel: KernelSandbox = { backend: "macos-seatbelt", spec };
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const fakeChild = { once: () => fakeChild, on: () => fakeChild } as unknown as ChildProcess;
    const spawnFn = ((cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return fakeChild;
    }) as unknown as typeof import("node:child_process").spawn;
    const started = spawnSandboxed(kernel, ["/bin/bash", "-l"], { cwd: "/", env: {}, stdin: "pipe", spawnFn });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect([calls[0]!.cmd, ...calls[0]!.args]).toEqual(wrapShellSpawn(kernel, "/bin/bash", ["-l"]));
    // `output` is the child's own streams (T-1035 added the field; a child with no streams has none).
    expect(await started.process.started).toEqual({ ok: true, child: fakeChild, output: { stdout: undefined, stderr: undefined } });
    expect(started.process.isStale()).toBe(false);
  });

  // T-1608: the pinned folders (home, temporary zone roots) are write roots themselves, so a Seatbelt start neither
  // creates nor watches them. These replace T-1187 SP-2·SP-3 and T-1190 ST-1~ST-9, which pinned a `skills/` that is
  // no longer pinned since T-1559.
  describe("T-1608 고정 폴더를 만들지도 감시하지도 않는다", () => {
    let root: string | undefined;
    afterEach(() => {
      if (root !== undefined) rmSync(root, { recursive: true, force: true });
      root = undefined;
    });

    const startIn = (home: string, spec: SandboxSpec) => {
      const calls: string[] = [];
      const fakeChild = { once: () => fakeChild, on: () => fakeChild } as unknown as ChildProcess;
      const spawnFn = ((cmd: string) => {
        calls.push(cmd);
        return fakeChild;
      }) as unknown as typeof import("node:child_process").spawn;
      const started = spawnSandboxed({ backend: "macos-seatbelt", spec }, ["/bin/true"], {
        cwd: home,
        env: {},
        stdin: "ignore",
        spawnFn,
      });
      return { started, calls };
    };

    it("SS-1 쓰기 루트 바로 아래의 없는 고정 항목이 있어도 시작은 Ok 이고 그 폴더를 만들지 않는다", () => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-pin-")));
      const home = path.join(root, "home");
      mkdirSync(home);
      const skills = path.join(home, "skills");
      const { started, calls } = startIn(home, makeSandboxSpec({ writePaths: [home], denyUnlinkPaths: [home, skills] }));
      expect(started.ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(existsSync(skills)).toBe(false);
    });

    it("SS-2 시작 뒤 고정 항목을 지우거나 옮겨 다시 만들거나 링크로 바꿔도 isStale 은 거짓", () => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-pin-")));
      const home = path.join(root, "home");
      const skills = path.join(home, "skills");
      mkdirSync(skills, { recursive: true });
      const { started } = startIn(home, makeSandboxSpec({ writePaths: [home], denyUnlinkPaths: [home, skills] }));
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const proc = started.process;
      expect(proc.isStale()).toBe(false);
      rmSync(skills, { recursive: true });
      expect(proc.isStale()).toBe(false);
      mkdirSync(skills);
      renameSync(skills, path.join(home, "skills.old"));
      mkdirSync(skills);
      expect(proc.isStale()).toBe(false);
      rmSync(skills, { recursive: true });
      const other = path.join(home, "other");
      mkdirSync(other);
      symlinkSync(other, skills);
      expect(proc.isStale()).toBe(false);
      renameSync(home, path.join(root, "moved"));
      expect(proc.isStale()).toBe(false);
    });
  });
});

describeKernel(
  "platform/sandbox/spawn-sandboxed — 실커널 bubblewrap",
  () => {
    let root: string;
    let home: string;
    let outer: Server;
    let gateway: Server;
    let hostIp: string;
    let outerPort: number;
    let gatewayPort: number;

    const listen = (server: Server, host: string): Promise<number> =>
      new Promise((resolve) => {
        server.listen(0, host, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
        });
      });

    beforeAll(async () => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-spawn-")));
      home = path.join(root, "home");
      mkdirSync(home);
      hostIp = hostNonLoopbackIPv4();
      outer = createServer((s) => s.end("outer\n"));
      gateway = createServer((s) => s.end("gateway\n"));
      outerPort = await listen(outer, hostIp);
      gatewayPort = await listen(gateway, "127.0.0.1");
    });
    afterAll(() => {
      outer.close();
      gateway.close();
      rmSync(root, { recursive: true, force: true });
    });

    const spec = (overrides: Partial<SandboxSpec> = {}): SandboxSpec =>
      makeSandboxSpec({ writePaths: [home], denyOutboundPorts: [gatewayPort], ...overrides });
    const tcp = (host: string, port: number): string =>
      `timeout 3 bash -c 'exec 3<>/dev/tcp/${host}/${port} && head -c 20 <&3' 2>/dev/null && echo " ok ${host}" || echo "no ${host}"`;

    it("SP-2·K-NET-1 네트워크 있는 spec: 첫 명령부터 밖(비-loopback)에는 닿고, 게이트웨이 127.0.0.1·10.0.2.2 에는 안 닿는다", async () => {
      const r = await run(
        machineKernel(spec()),
        [tcp(hostIp, outerPort), tcp("127.0.0.1", gatewayPort), tcp("10.0.2.2", gatewayPort)].join("; "),
        home,
      );
      expect(r.stdout).toContain(`outer\n ok ${hostIp}`);
      expect(r.stdout).toContain("no 127.0.0.1");
      expect(r.stdout).toContain("no 10.0.2.2");
    });

    it("SP-3 셸 정상 종료·셸 SIGKILL 뒤 slirp4netns 가 2초 안에 사라진다", async () => {
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const gone = async (pids: number[]): Promise<boolean> => {
        for (let i = 0; i < 40; i++) {
          if (pids.every((p) => !alive(p))) return true;
          await new Promise((r) => setTimeout(r, 50));
        }
        return false;
      };
      // 정상 종료
      const normal = spawnSandboxed(machineKernel(spec()), ["/bin/bash", "-c", "sleep 0.2"], {
        cwd: home,
        env: process.env,
        stdin: "ignore",
      });
      if (!normal.ok) throw normal.error;
      const normalChild = await startedChild(normal.process);
      const pids1 = normal.process.helperPids();
      expect(pids1.length).toBe(1);
      await collect(normalChild);
      expect(await gone(pids1)).toBe(true);

      // bwrap 에 SIGKILL
      const killed = spawnSandboxed(machineKernel(spec()), ["/bin/bash", "-c", "sleep 30"], {
        cwd: home,
        env: process.env,
        stdin: "ignore",
      });
      if (!killed.ok) throw killed.error;
      const killedChild = await startedChild(killed.process);
      const pids2 = killed.process.helperPids();
      killedChild.kill("SIGKILL");
      expect(await gone(pids2)).toBe(true);
    });

    it("SP-4 slirp4netns 가 바로 죽으면 ready 가 SandboxStartError, 명령은 실행되지 않고 오류 로그 1건", async () => {
      const stub = path.join(root, "slirp-stub.sh");
      writeFileSync(stub, "#!/bin/sh\nexit 1\n");
      chmodSync(stub, 0o755);
      const base = machineKernel(spec());
      if (base.backend !== "linux-bwrap") throw new Error("linux only");
      const kernel: KernelSandbox = { ...base, tools: { ...base.tools, slirp4netns: stub } };
      const marker = path.join(home, "ran-sp4");
      const logger = makeLogger();
      const started = spawnSandboxed(kernel, ["/bin/bash", "-c", `touch ${marker}`], {
        cwd: home,
        env: process.env,
        stdin: "ignore",
        logger,
      });
      if (!started.ok) throw started.error;
      const ready = await started.process.started;
      expect(ready.ok).toBe(false);
      if (!ready.ok) expect(ready.error).toBeInstanceOf(SandboxStartError);
      await new Promise((r) => setTimeout(r, 300));
      expect(existsSync(marker)).toBe(false);
      expect(logger.error.mock.calls.filter((c) => c[0] === "sandbox.spawn.failed")).toHaveLength(1);
    });

    it("SP-5 셸 전에 만들 자리를 못 만들면 아무것도 띄우지 않고 오류", () => {
      const notADir = path.join(root, "file-root");
      writeFileSync(notADir, "x");
      const logger = makeLogger();
      const started = spawnSandboxed(
        machineKernel(spec({ writePaths: [home, notADir], denyWritePaths: [path.join(notADir, "todo.md")] })),
        ["/bin/bash", "-c", "true"],
        { cwd: home, env: process.env, stdin: "ignore", logger },
      );
      expect(started.ok).toBe(false);
      if (!started.ok) expect(started.error).toBeInstanceOf(SandboxStartError);
      expect(logger.error.mock.calls.filter((c) => c[0] === "sandbox.spawn.failed")).toHaveLength(1);
    });

    it("UF-S 고정할 수 없는 파일이 denyUnlinkPaths 에 들면 셸을 띄우지 않고 prepare 오류 (T-1742)", () => {
      const pinnedFile = path.join(home, "uf-s-pinned.txt");
      writeFileSync(pinnedFile, "x");
      const marker = path.join(home, "ran-uf-s");
      const logger = makeLogger();
      const started = spawnSandboxed(
        machineKernel(spec({ denyUnlinkPaths: [pinnedFile] })),
        ["/bin/bash", "-c", `touch ${marker}`],
        { cwd: home, env: process.env, stdin: "ignore", logger },
      );
      expect(started.ok).toBe(false);
      if (!started.ok) {
        expect(started.error).toBeInstanceOf(SandboxStartError);
        expect((started.error as SandboxStartError).stage).toBe("prepare");
        expect(started.error.message).toContain(pinnedFile);
      }
      expect(existsSync(marker)).toBe(false);
      expect(logger.error.mock.calls.filter((c) => c[0] === "sandbox.spawn.failed")).toHaveLength(1);
    });

    describe("T-1035 outputKind", () => {
      const linuxBase = (): Extract<KernelSandbox, { backend: "linux-bwrap" }> => {
        const base = machineKernel(spec());
        if (base.backend !== "linux-bwrap") throw new Error("linux only");
        return base;
      };
      const stubTool = (name: string, body: string): string => {
        const file = path.join(root, name);
        writeFileSync(file, `#!/bin/sh\n${body}\n`);
        chmodSync(file, 0o755);
        return file;
      };
      const fdCount = (): number => readdirSync("/proc/self/fd").length;
      const start = (kernel: KernelSandbox, command: string, extra: { outputKind?: "socket" | "pipe"; logger?: ReturnType<typeof makeLogger> } = {}) => {
        const started = spawnSandboxed(kernel, ["/bin/bash", "-c", command], {
          cwd: home,
          env: process.env,
          stdin: "ignore",
          ...(extra.outputKind ? { outputKind: extra.outputKind } : {}),
          ...(extra.logger ? { logger: extra.logger } : {}),
        });
        if (!started.ok) throw started.error;
        return started.process.started;
      };
      const readAll = (stream: NodeJS.ReadableStream | null): Promise<string> =>
        new Promise((resolve) => {
          let text = "";
          stream?.on("data", (c: Buffer) => (text += c.toString()));
          stream?.once("close", () => resolve(text));
          if (stream === null) resolve(text);
        });

      it("P6 시작 실패를 pipe 로 5회 반복해도 fd 가 남지 않는다", async () => {
        const kernel: KernelSandbox = { ...linuxBase(), tools: { ...linuxBase().tools, slirp4netns: stubTool("p6-slirp.sh", "exit 1") } };
        const before = fdCount();
        for (let i = 0; i < 5; i++) {
          const ready = await start(kernel, "true", { outputKind: "pipe" });
          expect(ready.ok).toBe(false);
          if (!ready.ok) expect(ready.error).toBeInstanceOf(SandboxStartError);
        }
        await new Promise((r) => setTimeout(r, 300));
        expect(fdCount()).toBe(before);
      }, 30_000);

      it("P7 bwrap 의 setup 오류 꼬리가 pipe 에서도 오류 문구에 실린다", async () => {
        const kernel: KernelSandbox = { ...linuxBase(), tools: { ...linuxBase().tools, bwrap: stubTool("p7-bwrap.sh", "echo T1035-SETUP-FAIL >&2\nexit 1") } };
        const ready = await start(kernel, "true", { outputKind: "pipe" });
        expect(ready.ok).toBe(false);
        if (ready.ok) return;
        expect(ready.error).toBeInstanceOf(SandboxStartError);
        expect(ready.error.message).toContain("T1035-SETUP-FAIL");
      });

      for (const [label, mkfifo] of [
        ["P8a mkfifo 경로가 없으면", undefined],
        ["P8b mkfifo 가 실패하면", "stub"],
      ] as const) {
        it(`${label} pipe 시작은 prepare 오류, 명령은 실행되지 않고 오류 로그 1건`, async () => {
          const base = linuxBase();
          const tools = {
            bwrap: base.tools.bwrap,
            slirp4netns: base.tools.slirp4netns,
            ...(mkfifo === undefined ? {} : { mkfifo: stubTool("p8-mkfifo.sh", "exit 1") }),
          };
          const marker = path.join(home, `ran-${label.slice(0, 3)}`);
          const logger = makeLogger();
          const ready = await start({ ...base, tools }, `touch ${marker}`, { outputKind: "pipe", logger });
          expect(ready.ok).toBe(false);
          if (!ready.ok) {
            expect(ready.error).toBeInstanceOf(SandboxStartError);
            expect((ready.error as SandboxStartError).stage).toBe("prepare");
          }
          await new Promise((r) => setTimeout(r, 300));
          expect(existsSync(marker)).toBe(false);
          expect(logger.error.mock.calls.filter((c) => c[0] === "sandbox.spawn.failed")).toHaveLength(1);
        });
      }

      it("P9 outputKind 생략 시 output 은 child 의 스트림 그대로, 소켓이다", async () => {
        const ready = await start(machineKernel(spec()), "readlink /proc/self/fd/1");
        if (!ready.ok) throw ready.error;
        expect(ready.output.stdout).toBe(ready.child.stdout);
        expect(ready.output.stderr).toBe(ready.child.stderr);
        expect(await readAll(ready.output.stdout)).toMatch(/^socket:/);
      });

      it("P10 mkfifo 가 없어도 기본(socket) 경로는 그대로 돈다", async () => {
        const base = linuxBase();
        const ready = await start({ ...base, tools: { bwrap: base.tools.bwrap, slirp4netns: base.tools.slirp4netns } }, "echo ok");
        if (!ready.ok) throw ready.error;
        expect(await readAll(ready.output.stdout)).toBe("ok\n");
      });
    });

    it("SP-6·K-NET-3 무네트워크 spec: unix socket 생성이 거부되고 밖에도 안 닿는다", async () => {
      const r = await run(
        machineKernel(spec({ denyOutboundNetwork: true })),
        [
          `python3 -c 'import socket; socket.socket(socket.AF_UNIX)' 2>&1 | tail -1`,
          tcp(hostIp, outerPort),
          `getent hosts example.com >/dev/null && echo dns-ok || echo dns-no`,
        ].join("; "),
        home,
      );
      expect(r.stdout).toMatch(/PermissionError|Operation not permitted/);
      expect(r.stdout).toContain(`no ${hostIp}`);
      expect(r.stdout).toContain("dns-no");
    });

    it("K-NET-4 무네트워크 셸에서도 파이프·치환·백그라운드는 정상", async () => {
      const r = await run(
        machineKernel(spec({ denyOutboundNetwork: true })),
        `echo a | cat; echo "$(echo sub)"; ls / >/dev/null && echo ls-ok; (sleep 0.1; echo bg) & wait`,
        home,
      );
      expect(r.stdout).toBe("a\nsub\nls-ok\nbg\n");
    });

    it("K-NET-5 소유자 셸(네트워크 있음)은 unix socket 을 만들 수 있다", async () => {
      const r = await run(
        machineKernel(spec()),
        `python3 -c 'import socket; socket.socket(socket.AF_UNIX); print("unix-ok")'`,
        home,
      );
      expect(r.stdout).toContain("unix-ok");
    });

    it("SP-7 감시 경로: 시작 때 없던 읽기 거부 대상이 생기면 isStale 이 true", async () => {
      const aws = path.join(root, "fake-home", ".aws");
      mkdirSync(path.dirname(aws), { recursive: true });
      const started = spawnSandboxed(machineKernel(spec({ denyReadPaths: [aws] })), ["/bin/bash", "-c", "sleep 0.3"], {
        cwd: home,
        env: process.env,
        stdin: "ignore",
      });
      if (!started.ok) throw started.error;
      expect(started.process.isStale()).toBe(false);
      mkdirSync(aws);
      expect(started.process.isStale()).toBe(true);
      await collect(await startedChild(started.process));
    });

    it("bypass spec 은 아무것도 띄우지 않고 SandboxRefusedError", () => {
      const started = spawnSandboxed(
        machineKernel(spec({ denyUnlinkRoots: ["/"], broadWrite: { denyWrite: [], denyWriteSegments: [] } })),
        ["/bin/bash", "-c", "true"],
        { cwd: home, env: process.env, stdin: "ignore" },
      );
      expect(started.ok).toBe(false);
      if (!started.ok) {
        expect(started.error).toBeInstanceOf(SandboxRefusedError);
        expect((started.error as SandboxRefusedError).detail.reason).toBe("bypass");
      }
    });

    it("K-R2 셸의 유효 capability 는 0", async () => {
      const r = await run(machineKernel(spec()), "grep CapEff /proc/self/status", home);
      expect(r.stdout.trim(), r.stderr).toMatch(/CapEff:\s+0000000000000000/);
    });

    it("K-R1 읽기 거부 파일·폴더는 실행 사용자와 무관하게 EACCES", async () => {
      const secretFile = path.join(home, "memory.md");
      const sealed = path.join(root, "sealed");
      mkdirSync(sealed);
      writeFileSync(path.join(sealed, "s.txt"), "SEALED");
      writeFileSync(secretFile, "SECRET");
      const r = await run(
        machineKernel(spec({ denyReadPaths: [secretFile, sealed] })),
        `cat memory.md 2>&1; ls ${sealed} 2>&1; cat ${sealed}/s.txt 2>&1; true`,
        home,
      );
      expect(r.stdout).not.toContain("SECRET");
      expect(r.stdout).not.toContain("SEALED");
      expect(r.stdout.match(/Permission denied|No such file/g)?.length).toBe(3);
      expect(statSync(secretFile).size).toBe(6);
    });
  },
  { only: "linux-bwrap" },
);
