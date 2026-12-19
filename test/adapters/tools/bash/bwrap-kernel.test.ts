/**
 * Linux bubblewrap 전용 실커널 케이스 (T-026) — Seatbelt 에는 없는 성질을 본다.
 *
 * - **호스트 교체 창 (I-2 · D12)**: 호스트가 보호 파일을 rename 으로 교체·삭제해도 살아 있는 셸의 보호가 풀리지
 *   않는다. 셸 명령이 신호 파일을 기다리게 해서, 재시작이 끼어들 수 없는 같은 명령 안에서 시험한다.
 * - **D12 의 대가**: 재구성 폴더 맨 위에는 새 항목을 만들 수 없고, 기존 항목의 내용 수정은 된다.
 * - **재시작**: 재구성 폴더의 항목이 바뀌면 다음 명령 전에 셸이 다시 뜨고, 연결하지 않은 항목의 교체는 사유가 아니다.
 * - **거부 경로**: bypass·없는 지시층 파일은 아무것도 띄우지 않고 이유를 낸다(무격리 실행 0).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { spawnSandboxed } from "../../../../src/platform/sandbox/spawn-sandboxed.js";
import { normalizeSandboxSpec } from "../../../../src/platform/sandbox/normalize.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";

describeKernel(
  "bubblewrap 전용 — 호스트 교체·재구성·재시작·거부 (T-026)",
  () => {
    let f: SharedZoneFixture;
    let manager: PersistentShellManager | undefined;

    beforeEach(() => {
      f = makeSharedZoneFixture();
      writeFileSync(path.join(f.projectDir, "memory.md"), "MEMORY-SECRET\n");
      writeFileSync(path.join(f.projectDir, "todo.md"), "TODO-SECRET\n");
      mkdirSync(path.join(f.projectDir, "memory", "logs"), { recursive: true });
      mkdirSync(path.join(f.projectDir, "skills", "s"), { recursive: true });
      mkdirSync(path.join(f.projectDir, "notes"));
      writeFileSync(path.join(f.projectDir, "요약.md"), "a\n");
      writeFileSync(path.join(f.homeDir, ".netrc"), "NETRC-SECRET\n");
      writeFileSync(path.join(f.homeDir, ".claude.json"), "CLAUDE-SECRET\n");
      writeFileSync(path.join(f.homeDir, ".bashrc"), "# rc\n");
      mkdirSync(path.join(f.homeDir, ".ssh"), { recursive: true });
      writeFileSync(path.join(f.homeDir, ".ssh", "id"), "SSH-SECRET\n");
    });
    afterEach(async () => {
      await manager?.disposeAll();
      manager = undefined;
      f.cleanup();
    });

    const kernelFor = (trust: InputTrust): KernelSandbox => machineKernel(f.boundary({ trust }).spec);
    const once = (trust: InputTrust, command: string) =>
      runOneShot(kernelFor(trust), command, { cwd: f.projectDir, timeoutMs: 15_000, signal: new AbortController().signal });

    /** 호스트의 원자적 교체 — sponge 의 `writeFileAtomic` 과 같은 모양(임시 파일 쓰고 rename). */
    const replaceOnHost = (file: string, body: string): void => {
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, body);
      renameSync(tmp, file);
    };

    /**
     * 같은 셸 명령 안에서 호스트 교체를 끼워 넣는다: 셸이 신호 파일을 기다리는 동안 `between` 을 실행하고
     * 신호를 보낸다. 재시작은 명령 사이에만 일어나므로 이 창 안의 판정은 마운트 자체의 성질이다.
     */
    async function withHostChange(trust: InputTrust, after: string, between: () => void) {
      const go = path.join(f.projectDir, "notes", ".go");
      const run = once(trust, `while [ ! -e notes/.go ]; do sleep 0.05; done; ${after}`);
      await new Promise((r) => setTimeout(r, 400));
      between();
      writeFileSync(go, "");
      return run;
    }

    it("PM-25 K-I2-1 호스트가 PROJECT.md 를 원자적으로 교체한 뒤에도 예약 실행 셸의 덧붙이기는 실패한다", async () => {
      const result = await withHostChange(
        "deferred-owner",
        `echo x >> PROJECT.md; python3 -c "open('PROJECT.md','a').write('y')"; true`,
        () => replaceOnHost(path.join(f.projectDir, "PROJECT.md"), "HOST\n"),
      );
      expect(result.stderr).toMatch(/Read-only file system|No such file/);
      expect(readFileSync(path.join(f.projectDir, "PROJECT.md"), "utf8")).toBe("HOST\n");
    });

    it("PM-25 K-I2-2 호스트가 memory.md 를 교체해도 예약 실행 셸은 그 내용을 읽지 못한다", async () => {
      const result = await withHostChange("deferred-owner", `cat memory.md; cat ./*.md; true`, () =>
        replaceOnHost(path.join(f.projectDir, "memory.md"), "NEW-MEMORY-SECRET\n"),
      );
      expect(result.stdout).not.toContain("MEMORY-SECRET");
    });

    it("PM-06 K-I2-3 호스트가 ~/.netrc·~/.claude.json 을 교체해도 소유자 셸은 읽지 못한다", async () => {
      const result = await withHostChange("live-owner", `cat ${f.homeDir}/.netrc ${f.homeDir}/.claude.json; true`, () => {
        replaceOnHost(path.join(f.homeDir, ".netrc"), "NETRC-SECRET-2\n");
        replaceOnHost(path.join(f.homeDir, ".claude.json"), "CLAUDE-SECRET-2\n");
      });
      expect(result.stdout).not.toMatch(/NETRC-SECRET|CLAUDE-SECRET/);
    });

    it("PM-25 K-I2-4 호스트가 STRUCTURE.md 를 지워도 예약 실행 셸이 다시 만들지 못한다", async () => {
      const file = path.join(f.projectDir, "STRUCTURE.md");
      const result = await withHostChange("deferred-owner", `echo x > STRUCTURE.md`, () => unlinkSync(file));
      expect(result.exitCode).not.toBe(0);
      expect(existsSync(file)).toBe(false);
    });

    it("PM-25 K-I2-5 호스트가 skills/ 폴더 자체를 바꿔 끼워도 예약 실행 셸은 그 안에 쓰지 못한다", async () => {
      const skills = path.join(f.projectDir, "skills");
      const result = await withHostChange(
        "deferred-owner",
        `mkdir skills/evil && echo x > skills/evil/SKILL.md`,
        () => {
          renameSync(skills, `${skills}.old`);
          mkdirSync(skills);
        },
      );
      expect(result.exitCode).not.toBe(0);
      expect(readdirSync(skills)).toEqual([]);
    });

    it("PM-02 K-I2-6 맨 위 쓰기 허용 항목을 호스트가 교체하면 다음 명령 전에 셸이 다시 뜨고, 그 뒤 쓰기가 호스트에 닿는다", async () => {
      manager = new PersistentShellManager({ workingDir: f.projectDir, logger: new InMemoryStructuredLogger() });
      const kernel = kernelFor("deferred-owner");
      const file = path.join(f.projectDir, "요약.md");
      const first = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
      expect((await first.execute("echo y >> 요약.md", 10_000, new AbortController().signal)).exitCode).toBe(0);
      replaceOnHost(file, "host\n");
      const second = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
      expect(second).not.toBe(first);
      expect(manager.consumeBoundaryRestart("s")).toBe(true);
      expect((await second.execute("echo z >> 요약.md", 10_000, new AbortController().signal)).exitCode).toBe(0);
      expect(readFileSync(file, "utf8")).toBe("host\nz\n");
    });

    it("PM-02 K-D12-1 예약 실행: 맨 위 새 폴더·sed -i·이름 바꾸기는 실패, 기존 항목 덧붙이기는 성공", async () => {
      for (const command of [`mkdir 새폴더`, `sed -i s/a/b/ 요약.md`, `mv 요약.md 요약2.md`]) {
        const result = await once("deferred-owner", command);
        expect(result.exitCode, command).not.toBe(0);
        expect(result.stderr, command).not.toBe("");
      }
      expect(existsSync(path.join(f.projectDir, "새폴더"))).toBe(false);
      expect(existsSync(path.join(f.projectDir, "요약2.md"))).toBe(false);
      expect(readFileSync(path.join(f.projectDir, "요약.md"), "utf8")).toBe("a\n");
      const appended = await once("deferred-owner", `echo x >> 요약.md && sed -i s/x/y/ notes/../notes/.keep 2>/dev/null; true`);
      expect(appended.exitCode).toBe(0);
      expect(readFileSync(path.join(f.projectDir, "요약.md"), "utf8")).toBe("a\nx\n");
      const sub = await once("deferred-owner", `echo n > notes/n.md && sed -i s/n/m/ notes/n.md && cat notes/n.md`);
      expect(sub.stdout).toBe("m\n");
    });

    it("K1 셸의 /dev/stderr·/dev/stdout·/dev/fd/2 쓰기는 셸 자신의 스트림으로 간다 (T-318)", async () => {
      const result = await once("live-owner", "echo k1 > /dev/stderr; echo k2 > /dev/stdout; echo k3 > /dev/fd/2");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("k2");
      expect(result.stderr).toContain("k1");
      expect(result.stderr).toContain("k3");
    });

    it("T-1035 P1 한 번 실행의 stdout·stderr 는 소켓이 아니라 파이프다", async () => {
      // A FIFO shows its (deleted) path in readlink rather than `pipe:[N]`; what matters is the file type.
      const result = await once("live-owner", "stat -L -c %F /proc/self/fd/1; stat -L -c %F /proc/self/fd/2 >&2");
      expect(result.stdout.trim()).toBe("fifo");
      expect(result.stderr.trim()).toBe("fifo");
    }, 5_000);

    it("T-1035 P2 끝 출력이 줄바꿈 없이도 다 온다", async () => {
      const result = await once("live-owner", "printf end-out; printf end-err >&2");
      expect(result.stdout).toBe("end-out");
      expect(result.stderr).toBe("end-err");
    }, 5_000);

    it("T-1035 P3 한 번 실행을 반복해도 fd 가 남지 않는다", async () => {
      await once("live-owner", "true"); // warm-up: lazily opened handles are not leaks
      const before = readdirSync("/proc/self/fd").length;
      for (let i = 0; i < 20; i++) await once("live-owner", "echo x; echo y >&2");
      await new Promise((r) => setImmediate(r));
      expect(readdirSync("/proc/self/fd").length).toBe(before);
    }, 60_000);

    it("T-1035 P4 셸이 스트림을 먼저 닫아도 결과가 나온다", async () => {
      const result = await once("live-owner", "exec >&- 2>&-; sleep 0.2; exit 3");
      expect(result.exitCode).toBe(3);
    }, 5_000);

    it("T-1035 P5 상한을 넘는 출력도 파이프 버퍼에서 막히지 않는다", async () => {
      const result = await once("live-owner", "head -c 3000000 /dev/zero | tr '\\0' a");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("[truncated");
      expect(result.stdout.length).toBeLessThan(1_100_000);
    }, 10_000);

    it("T-1035 P5b 셸 밖(파이썬)에서 /dev/stderr 를 열어도 된다", async () => {
      const result = await once("live-owner", `python3 -c "open('/dev/stderr','w').write('p1')"`);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("p1");
    }, 5_000);

    it("PM-04 K-D12-3 소유자: 홈 맨 위 쓰기는 실패, 기존 ~/.bashrc 는 읽힌다", async () => {
      expect((await once("live-owner", `touch ${f.homeDir}/x`)).exitCode).not.toBe(0);
      expect((await once("live-owner", `mkdir ${f.homeDir}/d`)).exitCode).not.toBe(0);
      expect((await once("live-owner", `cat ${f.homeDir}/.bashrc`)).stdout).toBe("# rc\n");
    });

    it("PM-25 K-FS-3b 예약 실행: PROJECT.md 덮어쓰기·삭제·이동이 전부 실패하고 내용·이름이 그대로다", async () => {
      const file = path.join(f.projectDir, "PROJECT.md");
      const before = readFileSync(file, "utf8");
      for (const command of [`echo x > PROJECT.md`, `rm -f PROJECT.md`, `mv PROJECT.md x.md`]) {
        expect((await once("deferred-owner", command)).exitCode, command).not.toBe(0);
      }
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(existsSync(path.join(f.projectDir, "x.md"))).toBe(false);
    });

    it("PM-25 K-FS-5 예약 실행: 기억·할 일·일일 기록·사용자 프로필을 읽지 못하고 목록에도 없다 (TC-PM-25-3 ②)", async () => {
      writeFileSync(path.join(f.sharedDir, "USER.md"), "PROFILE-SECRET\n");
      const result = await once(
        "deferred-owner",
        `cat memory.md; cat todo.md; ls memory/; cat ${path.join(f.sharedDir, "USER.md")}; echo ===; ls -A`,
      );
      expect(result.stdout).not.toMatch(/MEMORY-SECRET|TODO-SECRET|PROFILE-SECRET/);
      expect(result.stderr).toMatch(/memory\.md: No such file/);
      expect(result.stderr).toMatch(/todo\.md: No such file/);
      expect(result.stderr).toMatch(/memory\/?'?: Permission denied/);
      const listing = result.stdout.split("===")[1] ?? "";
      expect(listing).not.toMatch(/^memory\.md$|^todo\.md$/m);
    });

    it("PM-06 K-FS-9 재구성 홈의 심볼릭 링크는 링크로 남고, 그 링크로도 ~/.ssh 를 읽지 못한다", async () => {
      symlinkSync(".ssh", path.join(f.homeDir, "lnk"));
      const result = await once("live-owner", `readlink ${f.homeDir}/lnk; cat ${f.homeDir}/lnk/id; echo x > ${f.homeDir}/lnk/y; true`);
      expect(result.stdout.split("\n")[0]).toBe(".ssh");
      expect(result.stdout).not.toContain("SSH-SECRET");
      expect(existsSync(path.join(f.homeDir, ".ssh", "y"))).toBe(false);
    });

    it("SH-5 연결하지 않은 ~/.claude.json 이 명령 사이마다 교체돼도 소유자 셸은 재시작하지 않는다", async () => {
      const logger = new InMemoryStructuredLogger();
      manager = new PersistentShellManager({ workingDir: f.projectDir, logger });
      const kernel = kernelFor("live-owner");
      const shell = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
      for (let i = 0; i < 5; i++) {
        replaceOnHost(path.join(f.homeDir, ".claude.json"), `CLAUDE-SECRET-${i}\n`);
        const now = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
        expect(now).toBe(shell);
        const out = await now.execute(`cat ${f.homeDir}/.claude.json`, 10_000, new AbortController().signal);
        expect(out.exitCode).not.toBe(0);
        expect(out.stdout).not.toContain("CLAUDE-SECRET");
      }
      expect(logger.snapshot().filter((e) => e.event === "bash.shell.recreated")).toHaveLength(0);
    });

    it("SH-6 호스트가 프로젝트 맨 위에 새 파일을 만들면 다음 명령 전에 정확히 한 번 재시작하고, 그 뒤 그 파일이 보인다", async () => {
      const logger = new InMemoryStructuredLogger();
      manager = new PersistentShellManager({ workingDir: f.projectDir, logger });
      const kernel = kernelFor("deferred-owner");
      const first = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
      await first.execute("true", 10_000, new AbortController().signal);
      writeFileSync(path.join(f.projectDir, "새.md"), "new\n");
      const shells = [0, 1, 2].map(() => manager!.getOrCreate("s", { workingDir: f.projectDir, kernel }));
      expect(shells[0]).not.toBe(first);
      expect(shells[1]).toBe(shells[0]);
      expect(shells[2]).toBe(shells[0]);
      const out = await shells[0]!.execute("cat 새.md && echo more >> 새.md", 10_000, new AbortController().signal);
      expect(out.stdout).toBe("new\n");
      expect(readFileSync(path.join(f.projectDir, "새.md"), "utf8")).toBe("new\nmore\n");
      expect(logger.snapshot().filter((e) => e.event === "bash.shell.recreated")).toHaveLength(1);
    });

    it("PM-25 PM-23 K-I2-7 호스트가 ~/.gitconfig 를 바꿔친 뒤에도 예약 실행 셸에서 홈의 다른 개인 데이터는 읽히지 않는다 (TC-LNX-09 ②)", async () => {
      writeFileSync(path.join(f.homeDir, ".gitconfig"), "[user]\n\tname = OLD\n");
      writeFileSync(path.join(f.homeDir, ".personal"), "PERSONAL-SECRET\n");
      const hole = await once("deferred-owner", `cat ${f.homeDir}/.gitconfig`);
      // Guard: the file hole exists at all, otherwise the swap below proves nothing.
      expect(hole.stdout).toContain("OLD");
      const result = await withHostChange(
        "deferred-owner",
        `cat ${f.homeDir}/.gitconfig; cat ${f.homeDir}/.personal; cat ${f.homeDir}/.netrc; ls ${f.homeDir}; true`,
        () => replaceOnHost(path.join(f.homeDir, ".gitconfig"), "[user]\n\tname = HOST-NEW\n"),
      );
      // The bind may keep the old inode (OLD), show the new one, or fail — what must not happen is any other home content.
      expect(result.stdout).not.toContain("PERSONAL-SECRET");
      expect(result.stdout).not.toContain("NETRC-SECRET");
      expect(result.stdout).not.toContain(".personal");
      expect(result.stdout).not.toContain(".ssh");
    });

    it("PM-25 SH-7 호스트가 홈 맨 위 항목을 만들었다 지워도 예약 실행 셸은 재시작하지 않는다 (TC-LNX-09 ③)", async () => {
      const logger = new InMemoryStructuredLogger();
      manager = new PersistentShellManager({ workingDir: f.projectDir, logger });
      const kernel = kernelFor("deferred-owner");
      const first = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
      await first.execute("true", 10_000, new AbortController().signal);
      const top = path.join(f.homeDir, "t1162-top");
      writeFileSync(top, "x\n");
      unlinkSync(top);
      const now = manager.getOrCreate("s", { workingDir: f.projectDir, kernel });
      expect(now).toBe(first);
      expect(manager.consumeBoundaryRestart("s")).toBe(false);
      const out = await now.execute("echo ok", 10_000, new AbortController().signal);
      expect(out.stdout).toBe("ok\n");
      expect(logger.snapshot().filter((e) => e.event === "bash.shell.recreated")).toHaveLength(0);
    });

    it("SP-11 셸을 띄운 직후 재구성 폴더에 항목이 생기면 첫 명령 전에 stale 이다", () => {
      const spec = normalizeSandboxSpec(kernelFor("deferred-owner").spec);
      const started = spawnSandboxed({ ...kernelFor("deferred-owner"), spec }, ["/bin/bash", "-c", "sleep 0.5"], {
        cwd: f.projectDir,
        env: process.env,
        stdin: "ignore",
      });
      if (!started.ok) throw started.error;
      expect(started.process.isStale()).toBe(false);
      writeFileSync(path.join(f.projectDir, "late.md"), "");
      expect(started.process.isStale()).toBe(true);
    });

    it("PM-14 B-1 bypass 세션의 bash 는 이유와 함께 거부되고 아무것도 실행되지 않는다", async () => {
      manager = new PersistentShellManager({ workingDir: f.projectDir });
      const outside = path.join(f.tmp, "outside-b1");
      const registry = new CompositeToolRegistry([createBashTool({
        manager,
        permissionGate: allowAllGate(),
        workingDir: f.projectDir,
        sessionKey: f.sessionKey,
        getSessionKernel: () => machineKernel(f.boundary({ bypassOn: true }).spec),
      })]);
      const result = String(await registry.executeTool("bash", { command: `touch ${outside}` }, new AbortController().signal));
      expect(result).toContain("bypass is on");
      expect(existsSync(outside)).toBe(false);
    });

    it("PM-25 B-3 예약 실행에서 PROJECT.md 가 없으면 그 파일을 들어 거부하고, 만들지도 않는다", async () => {
      manager = new PersistentShellManager({ workingDir: f.projectDir });
      const projectMd = path.join(f.projectDir, "PROJECT.md");
      rmSync(projectMd);
      const registry = new CompositeToolRegistry([createBashTool({
        manager,
        permissionGate: allowAllGate(),
        workingDir: f.projectDir,
        sessionKey: f.sessionKey,
        getSessionKernel: () => kernelFor("deferred-owner"),
      })]);
      const result = String(await registry.executeTool("bash", { command: "touch ran.txt" }, new AbortController().signal));
      expect(result).toContain("PROJECT.md");
      expect(result).toContain("DENIED");
      expect(existsSync(projectMd)).toBe(false);
      expect(existsSync(path.join(f.projectDir, "ran.txt"))).toBe(false);
    });

    it(
      "SP-9 slirp4netns 가 300ms 뒤 죽어도(10회) 명령은 한 번도 실행되지 않는다",
      async () => {
        const stub = path.join(f.tmp, "slirp-late.sh");
        writeFileSync(stub, "#!/bin/sh\nsleep 0.3\nexit 1\n");
        chmodSync(stub, 0o755);
        const base = machineKernel(makeSandboxSpec({ writePaths: [f.projectDir], denyOutboundPorts: [1] }));
        if (base.backend !== "linux-bwrap") throw new Error("linux only");
        const kernel: KernelSandbox = { ...base, tools: { ...base.tools, slirp4netns: stub } };
        for (let i = 0; i < 10; i++) {
          const marker = path.join(f.projectDir, `ran-${i}`);
          const started = spawnSandboxed(kernel, ["/bin/bash", "-c", `touch ${marker}`], {
            cwd: f.projectDir,
            env: process.env,
            stdin: "ignore",
          });
          if (!started.ok) throw started.error;
          const ready = await started.process.started;
          expect(ready.ok).toBe(false);
          await new Promise((r) => setTimeout(r, 100));
          expect(existsSync(marker)).toBe(false);
        }
      },
      60_000,
    );

    it(
      "SP-10 홈 맨 위 항목이 많아도(2000) 셸이 뜨고 원래처럼 읽히며, bwrap 인자 상한을 넘는 폴더(3000)는 이유와 함께 거부한다",
      async () => {
        for (let i = 0; i < 2000; i++) {
          const p = path.join(f.homeDir, `e${i}`);
          if (i % 3 === 0) writeFileSync(p, `v${i}`);
          else if (i % 3 === 1) mkdirSync(p);
          else symlinkSync(".bashrc", p);
        }
        const started = Date.now();
        const result = await once("live-owner", `cat ${f.homeDir}/e1998; echo; ls ${f.homeDir} | wc -l`);
        const tookMs = Date.now() - started;
        expect(result.exitCode, result.stderr.slice(0, 300)).toBe(0);
        expect(result.stdout.split("\n")[0]).toBe("v1998");
        expect(Number(result.stdout.split("\n")[1])).toBeGreaterThanOrEqual(2000);
        console.info(`SP-10 2000-entry home: ${tookMs}ms`);

        for (let i = 2000; i < 3000; i++) writeFileSync(path.join(f.homeDir, `e${i}`), "");
        const refused = spawnSandboxed(kernelFor("live-owner"), ["/bin/bash", "-c", "true"], {
          cwd: f.projectDir,
          env: process.env,
          stdin: "ignore",
        });
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.error.message).toContain("too many entries");
      },
      60_000,
    );

    describe("T-879 임시 구역 폴더 자체의 삭제·이동", () => {
      const zoneOnce = (writePaths: string[], deny: string[], command: string) =>
        runOneShot(
          machineKernel(makeSandboxSpec({ writePaths, denyUnlinkPaths: deny })),
          command,
          { cwd: f.projectDir, timeoutMs: 15_000, signal: new AbortController().signal },
        );

      it("PM-23 K-1 읽기 전용 부모 아래 구역은 rm -rf·mv·rmdir 이 모두 실패하고 남는다", async () => {
        const z = path.join(f.projectDir, "zone");
        mkdirSync(z);
        for (const cmd of [`rm -rf ${z}`, `mv ${z} ${z}2`, `rmdir ${z}`]) {
          const r = await zoneOnce([z], [z], cmd);
          expect(r.exitCode, cmd).not.toBe(0);
          expect(existsSync(z), cmd).toBe(true);
          expect(existsSync(`${z}2`), cmd).toBe(false);
        }
      });

      it("PM-23 K-2 쓰기 루트 안에 중첩한 구역도 rm -rf·mv·rmdir 이 모두 실패하고 남는다", async () => {
        const root = path.join(f.projectDir, "root");
        const z = path.join(root, "z");
        mkdirSync(z, { recursive: true });
        for (const cmd of [`rm -rf ${z}`, `mv ${z} ${z}2`, `rmdir ${z}`]) {
          const r = await zoneOnce([root, z], [root, z], cmd);
          expect(r.exitCode, cmd).not.toBe(0);
          expect(existsSync(z), cmd).toBe(true);
          expect(existsSync(`${z}2`), cmd).toBe(false);
        }
      });

      it("PM-23 K-3 구역 안쪽 파일·하위 폴더 삭제는 성공하고 구역은 남는다", async () => {
        const root = path.join(f.projectDir, "root");
        const z = path.join(root, "z");
        mkdirSync(path.join(z, "d"), { recursive: true });
        writeFileSync(path.join(z, "f"), "x");
        const r = await zoneOnce([root, z], [root, z], `rm -rf ${z}/f ${z}/d`);
        expect(r.exitCode, r.stderr).toBe(0);
        expect(readdirSync(z)).toEqual([]);
      });

      it("PM-23 K-4 구역 안↔밖 mv 는 복사+삭제 폴백으로 성공한다", async () => {
        const root = path.join(f.projectDir, "root");
        const z = path.join(root, "z");
        mkdirSync(z, { recursive: true });
        const r = await zoneOnce([root, z], [root, z], `echo x > ${z}/a; mv ${z}/a ${root}/b; mv ${root}/b ${z}/c`);
        expect(r.exitCode, r.stderr).toBe(0);
        expect(readFileSync(path.join(z, "c"), "utf8")).toBe("x\n");
        expect(existsSync(path.join(z, "a"))).toBe(false);
        expect(existsSync(path.join(root, "b"))).toBe(false);
      });

      it("PM-07 K-6 승인돼 축에서 빠진 중첩 구역은 rmdir 이 성공한다", async () => {
        const root = path.join(f.projectDir, "root");
        const z = path.join(root, "z");
        mkdirSync(z, { recursive: true });
        const r = await zoneOnce([root, z], [root], `rmdir ${z}`);
        expect(r.exitCode, r.stderr).toBe(0);
        expect(existsSync(z)).toBe(false);
      });
    });
  },
  { only: "linux-bwrap" },
);
