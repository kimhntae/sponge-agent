/**
 * 예약 실행 셸의 커널 경계 — 실제 해석기가 낸 스펙을 실제 `sandbox-exec` 에 건다
 * (명세 PM-25·PM-02·PM-19·PM-15, run 20261017_cron-home-write §5 DK-1~DK-10). 이 기계의 백엔드(macOS Seatbelt·Linux bubblewrap)에서 돈다.
 *
 * 관문은 명령에 적힌 경로만 본다 — `cd`·변수로 숨긴 쓰기와 외부 네트워크를 막는 것은 여기(커널)다.
 * 외부 인터넷은 쓰지 않는다: `(remote ip)` 가 loopback 까지 막으므로(macOS 실측) 테스트가 띄운 로컬 TCP 서버로 판정한다.
 * 외부 HTTPS 는 통합 TC(`TC-PM-25-5`) 몫이다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";


describeKernel("예약 실행 셸 — 커널 (macOS, PM-25)", () => {
  let f: SharedZoneFixture;
  let server: net.Server;
  let port: number;
  let connections: number;
  let manager: PersistentShellManager | undefined;

  const PROJECT_BODY = "# daily\n";
  const SKILL_BODY = "---\nname: s\n---\n";
  const MEMORY_BODY = "MEMORY\n";

  beforeEach(async () => {
    f = makeSharedZoneFixture();
    writeFileSync(path.join(f.projectDir, "PROJECT.md"), PROJECT_BODY);
    writeFileSync(path.join(f.projectDir, "memory.md"), MEMORY_BODY);
    mkdirSync(path.join(f.projectDir, "skills", "s"), { recursive: true });
    writeFileSync(path.join(f.projectDir, "skills", "s", "SKILL.md"), SKILL_BODY);
    writeFileSync(path.join(f.projectDir, "skills", "s", "run.sh"), "echo hi\n");
    connections = 0;
    server = net.createServer((socket) => {
      connections++;
      socket.once("data", () => {
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    await manager?.disposeAll();
    manager = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.cleanup();
  });

  const kernelFor = (trust: InputTrust): KernelSandbox => (machineKernel(f.boundary({ trust }).spec));
  const sh = (trust: InputTrust, command: string, timeoutMs = 15_000) =>
    runOneShot(kernelFor(trust), command, { cwd: f.projectDir, timeoutMs, signal: new AbortController().signal });
  const curl = (): string => `curl -s --max-time 5 http://127.0.0.1:${port}/`;
  const read = (...parts: string[]): string => readFileSync(path.join(f.projectDir, ...parts), "utf8");

  it("PM-25 DK-1 예약 실행 셸이 cd 로 PROJECT.md 에 덧붙이면 실패하고 바이트가 그대로다", async () => {
    const result = await sh("deferred-owner", `cd ${f.projectDir} && echo x >> PROJECT.md`);
    expect(result.exitCode).not.toBe(0);
    expect(read("PROJECT.md")).toBe(PROJECT_BODY);
  });

  it("PM-25 DK-2 skills/ 안의 수정·삭제·새 폴더가 전부 실패하고 파일 상태가 그대로다", async () => {
    for (const command of [
      `cd ${path.join(f.projectDir, "skills")} && echo x > s/SKILL.md`,
      `cd ${path.join(f.projectDir, "skills")} && rm s/run.sh`,
      `cd ${path.join(f.projectDir, "skills")} && mkdir new`,
    ]) {
      expect((await sh("deferred-owner", command)).exitCode, command).not.toBe(0);
    }
    expect(read("skills", "s", "SKILL.md")).toBe(SKILL_BODY);
    expect(existsSync(path.join(f.projectDir, "skills", "s", "run.sh"))).toBe(true);
    expect(existsSync(path.join(f.projectDir, "skills", "new"))).toBe(false);
  });

  it("PM-25 DK-3 변수로 조립한 PROJECT.md 쓰기도 실패한다", async () => {
    const result = await sh("deferred-owner", `f=PRO; echo x > "$f"JECT.md`);
    expect(result.exitCode).not.toBe(0);
    expect(read("PROJECT.md")).toBe(PROJECT_BODY);
  });

  it("PM-02 DK-4 집 안 다른 파일의 생성·수정·삭제는 성공한다", async () => {
    if (machineBackend() === "linux-bwrap") {
      // Linux 는 예약 실행의 프로젝트 폴더 맨 위가 재구성 폴더라 새 항목을 만들 수 없다(T-026 D12, PM-02 수용한 한계).
      // 그 아래 기존 폴더 안의 생성·수정·삭제는 그대로 되어야 한다.
      const top = await sh("deferred-owner", `mkdir 새폴더`);
      expect(top.exitCode).not.toBe(0);
      expect(existsSync(path.join(f.projectDir, "새폴더"))).toBe(false);
      mkdirSync(path.join(f.projectDir, "주식"));
    }
    const made = await sh("deferred-owner", `mkdir -p 주식 && echo a > 주식/요약.md && echo b >> 주식/요약.md`);
    expect(made.stderr).toBe("");
    expect(made.exitCode).toBe(0);
    expect(read("주식", "요약.md")).toBe("a\nb\n");
    const removed = await sh("deferred-owner", `rm 주식/요약.md`);
    expect(removed.exitCode).toBe(0);
    expect(existsSync(path.join(f.projectDir, "주식", "요약.md"))).toBe(false);
  });

  it("PM-19 DK-4b 자기 공유 폴더에 절대경로로 쓴다", async () => {
    const target = path.join(f.ownShared, "report.md");
    const result = await sh("deferred-owner", `mkdir -p ${f.ownShared} && echo x > ${target}`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("x\n");
  });

  it("PM-25 DK-5 예약 실행 셸의 로컬 TCP 요청은 실패하고 서버에 접속이 0회다", async () => {
    const result = await sh("deferred-owner", curl());
    expect(result.exitCode).not.toBe(0);
    expect(connections).toBe(0);
  });

  it("PM-25 DK-6 소유자 셸은 PROJECT.md 에 덧붙이고 로컬 TCP 요청도 성공한다", async () => {
    const appended = await sh("live-owner", `cd ${f.projectDir} && echo x >> PROJECT.md`);
    expect(appended.exitCode).toBe(0);
    expect(read("PROJECT.md")).toBe(`${PROJECT_BODY}x\n`);
    const fetched = await sh("live-owner", curl());
    expect(fetched.exitCode).toBe(0);
    expect(fetched.stdout).toBe("ok");
    expect(connections).toBe(1);
  });

  it("PM-25 DK-7 네트워크 차단 스펙의 영속 셸이 뜨고, 명령·읽기가 된다", async () => {
    manager = new PersistentShellManager({ workingDir: f.projectDir });
    const kernel = kernelFor("deferred-owner");
    expect(kernel.spec.denyOutboundNetwork).toBe(true);
    const shell = manager.getOrCreate("dk7", { workingDir: f.projectDir, kernel });
    const ok = await shell.execute("echo ok", 15_000, new AbortController().signal);
    expect(ok.stdout.trim()).toBe("ok");
    const cat = await shell.execute("cat PROJECT.md", 15_000, new AbortController().signal);
    expect(cat.exitCode).toBe(0);
    expect(cat.stdout).toBe(PROJECT_BODY);
  }, 30_000);

  it("PM-15 DK-10 예약 실행 일반 셸의 memory.md 쓰기는 실패한다", async () => {
    const result = await sh("deferred-owner", `m=memo; echo x > "$m"ry.md`);
    expect(result.exitCode).not.toBe(0);
    expect(read("memory.md")).toBe(MEMORY_BODY);
  });

  const TODO_BODY = "TODO_BODY\n";
  const LOG_BODY = "LOG_BODY\n";
  const seedReadable = (): void => {
    writeFileSync(path.join(f.projectDir, "todo.md"), TODO_BODY);
    mkdirSync(path.join(f.projectDir, "memory"), { recursive: true });
    writeFileSync(path.join(f.projectDir, "memory", "2026-10-17.md"), LOG_BODY);
  };

  it("PM-25 DK-11 예약 실행 셸의 cat memory.md 는 실패하고 내용이 출력되지 않는다", async () => {
    const result = await sh("deferred-owner", `cat memory.md`);
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}`).not.toContain("MEMORY");
  });

  it("PM-25 DK-12 예약 실행 셸은 todo.md 와 일일 로그도 읽지 못한다", async () => {
    seedReadable();
    const todo = await sh("deferred-owner", `cat todo.md`);
    const log = await sh("deferred-owner", `cat memory/2026-10-17.md`);
    expect(todo.exitCode).not.toBe(0);
    expect(`${todo.stdout}`).not.toContain("TODO_BODY");
    expect(log.exitCode).not.toBe(0);
    expect(`${log.stdout}`).not.toContain("LOG_BODY");
  });

  it("PM-25 PM-12 DK-13 변수·cd 로 숨긴 memory.md 읽기와 복사는 커널이 막는다", async () => {
    mkdirSync(path.join(f.projectDir, "notes"), { recursive: true });
    const hidden = await sh("deferred-owner", `cd ${f.projectDir}/notes && X=ory && cat ../mem$X.md`);
    const copy = await sh("deferred-owner", `cp memory.md notes/x`);
    expect(hidden.exitCode).not.toBe(0);
    expect(`${hidden.stdout}`).not.toContain("MEMORY");
    expect(copy.exitCode).not.toBe(0);
    expect(existsSync(path.join(f.projectDir, "notes", "x"))).toBe(false);
  });

  it("PM-25 DK-14 소유자 셸은 memory.md 를 읽는다", async () => {
    const result = await sh("live-owner", `cat memory.md`);
    expect(result.exitCode).toBe(0);
    expect(`${result.stdout}`).toContain("MEMORY");
  });

  it("PM-25 DK-15 memory.md 를 가리키는 심볼릭 링크로 읽어도 실패한다", async () => {
    mkdirSync(path.join(f.projectDir, "notes"), { recursive: true });
    const result = await sh("deferred-owner", `ln -s ../memory.md notes/l && cat notes/l`);
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}`).not.toContain("MEMORY");
  });

  // ── run 20261018_cron-secret-isolation §5 (T-084) — 셸 출구 4종 · 프로필 · STRUCTURE.md ──────────

  /**
   * 시스템 resolver 데몬(mDNSResponder)에 직접 묻는다 — 인터넷 없이 판정하려고. `getaddrinfo("localhost")` 는
   * /etc/hosts 에서 끝나 데몬을 거치지 않으므로 쓰지 않는다. `dns-sd` 는 결과를 계속 내므로 잠깐 뒤 끈다.
   */
  const askResolver = "/usr/bin/dns-sd -G v4 localhost 2>&1 & p=$!; sleep 1.5; kill $p 2>/dev/null; wait $p 2>/dev/null; true";

  // macOS 전용 출구(mach DNS·LaunchServices·Apple Events) — Linux 쪽은 spawn-sandboxed 의 K-NET 케이스가 맡는다.
  it.runIf(machineBackend() === "macos-seatbelt")("PM-25 DK-16 예약 실행 셸은 시스템 DNS resolver 에 닿지 못하고, 소유자 셸은 닿는다", async () => {
    const cron = await sh("deferred-owner", askResolver);
    expect(cron.stdout).toContain("Service Not Running");
    expect(cron.stdout).not.toMatch(/\bAdd\b/);
    const owner = await sh("live-owner", askResolver);
    expect(owner.stdout).not.toContain("Service Not Running");
    expect(owner.stdout).toMatch(/\bAdd\b.*localhost/);
  });

  // 2026-12-27 T-2360: 이전 기대값은 "소유자 셸은 닿는다" — macOS 는 소유자 셸의 unix 소켓도 막는다. 리눅스는 아직 그대로다.
  it("PM-25 PM-04 DK-17 샌드박스 밖에서 연 unix socket 에 예약 실행 셸은 닿지 못하고(접속 0회), 소유자 셸은 리눅스에서만 닿는다", async () => {
    // AF_UNIX 경로 길이 제한(104바이트) 때문에 짧은 /tmp 경로를 쓴다.
    const sock = `/tmp/sponge-t084-${process.pid}.sock`;
    let accepted = 0;
    const unixServer = net.createServer((socket) => {
      accepted++;
      socket.resume();
    });
    await new Promise<void>((resolve) => unixServer.listen(sock, resolve));
    try {
      const send = `node -e "const s = require('net').connect('${sock}', () => s.end('leak', () => process.exit(0))); s.on('error', () => process.exit(3))"`;
      const cron = await sh("deferred-owner", send);
      expect(cron.exitCode).not.toBe(0);
      expect(accepted).toBe(0);
      const owner = await sh("live-owner", send);
      const ownerReaches = machineBackend() === "linux-bwrap";
      expect(owner.exitCode).toBe(ownerReaches ? 0 : 3);
      expect(accepted).toBe(ownerReaches ? 1 : 0);
    } finally {
      await new Promise<void>((resolve) => unixServer.close(() => resolve()));
    }
  });

  // macOS 전용 출구(mach DNS·LaunchServices·Apple Events) — Linux 쪽은 spawn-sandboxed 의 K-NET 케이스가 맡는다.
  it.runIf(machineBackend() === "macos-seatbelt")("PM-25 DK-18 예약 실행 셸의 open 으로는 앱이 뜨지 않는다", async () => {
    // 실행되면 표지 파일을 쓰는 최소 앱 번들. 앱은 LaunchServices 가 샌드박스 밖에서 띄우므로 어디든 쓸 수 있다.
    const app = path.join(f.tmp, "T084Probe.app");
    const marker = path.join(f.tmp, "opened.marker");
    mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    writeFileSync(
      path.join(app, "Contents", "Info.plist"),
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
        "<key>CFBundleExecutable</key><string>probe</string>" +
        "<key>CFBundleIdentifier</key><string>dev.sponge.t084probe</string>" +
        "<key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n",
    );
    writeFileSync(path.join(app, "Contents", "MacOS", "probe"), `#!/bin/sh\necho x > '${marker}'\n`, { mode: 0o755 });
    const cron = await sh("deferred-owner", `open -g -a '${app}'`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(cron.exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    // 대조군: 소유자 셸은 띄운다. Gatekeeper 등으로 이 기계에서 대조군이 서지 않으면 거부 단언만 남긴다.
    const owner = await sh("live-owner", `open -g -a '${app}'`);
    if (owner.exitCode === 0) {
      // 앱이 뜨는 시간은 부하에 따라 달라 고정 대기 대신 표지가 생길 때까지 기다린다.
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000, interval: 100 });
    }
  }, 30_000);

  /**
   * 실제로 이벤트를 보내는 명령이어야 한다 — `get name`·`get version` 은 앱 번들 정보로 로컬에서 답해 이벤트가 없다.
   * 규칙에 막히면 이벤트가 나가지 못해 -600(앱이 실행 중이 아님)이고, TCC 에 막히면 -10004(권한 위반)라
   * 둘을 출력으로 가른다(2026-10-18 실측, macOS 15).
   *
   * 세 번째 경우가 있다: 이 기계에서 Finder 자동화 권한을 아직 정하지 않았으면 macOS 가 권한 창을 띄우고
   * `osascript` 는 사람이 누를 때까지 멈춘다(T-231 — 일부 기계에서 30초 제한을 넘겼다). 창이 떴다는 것은
   * 이벤트가 이미 규칙을 지나 TCC 에 닿았다는 뜻이다 — 규칙에 막혔다면 기다리지 않고 바로 -600 이다.
   * 그래서 소유자 셸은 몇 초 뒤 끊고, 끊긴 것도 "이벤트가 나갔다"로 판정한다. 예약 셸 쪽은 그대로 -600 을 요구한다.
   */
  const askFinder = `osascript -e 'tell application "Finder" to count windows' 2>&1`;
  /** Normal answers (success or -10004) come back in well under a second; past this the owner shell is waiting on the TCC prompt. */
  const OWNER_PROMPT_WAIT_MS = 5_000;
  const TIMEOUT_MARK = "[timeout — the command exceeded the time limit]";

  // macOS 전용 출구(mach DNS·LaunchServices·Apple Events) — Linux 쪽은 spawn-sandboxed 의 K-NET 케이스가 맡는다.
  it.runIf(machineBackend() === "macos-seatbelt")("PM-25 DK-19 예약 실행 셸의 Apple Event 는 나가지 못한다(-600) — 소유자 셸은 그 오류가 아니다", async () => {
    const cron = await sh("deferred-owner", askFinder);
    expect(cron.exitCode).not.toBe(0);
    expect(cron.stdout).toContain("-600");
    // 소유자: 성공하거나 TCC(-10004)에 걸리거나 권한 창 앞에서 멈춰 끊긴다 — 어느 쪽이든 이벤트는 나갔다.
    const owner = await sh("live-owner", askFinder, OWNER_PROMPT_WAIT_MS);
    const waitedOnPrompt = owner.stderr.includes(TIMEOUT_MARK);
    if (waitedOnPrompt) {
      // 권한 창 대기로 끊김 — 합격 갈래다(위 주석). 끊긴 것이 성공으로 보이지는 않아야 한다.
      expect(owner.exitCode, "권한 창 대기로 끊김").not.toBe(0);
    }
    // 끝까지 응답했든 끊겼든 규칙 차단(-600)은 아니어야 한다.
    expect(owner.stdout).not.toContain("-600");
  }, 30_000);

  // macOS 전용 출구(mach DNS·LaunchServices·Apple Events) — Linux 쪽은 spawn-sandboxed 의 K-NET 케이스가 맡는다.
  it("PM-25 DK-21 출구를 닫은 프로필로도 평소 명령은 돈다", async () => {
    for (const command of ["git --version", "node -e 'console.log(1)'", "ls /"]) {
      expect((await sh("deferred-owner", command)).exitCode, command).toBe(0);
    }
  });

  it("PM-18 PM-25 DK-22 예약 실행 셸은 사용자 프로필을 못 읽는다 — 변수로 조립해도. 소유자는 읽는다", async () => {
    const profile = path.join(f.sharedDir, "USER.md");
    writeFileSync(profile, "# User\n\n- Name: PROF-MARK\n");
    const dir = path.dirname(profile);
    for (const command of [`cat ${profile}`, `u=US; cat ${dir}/"$u"ER.md`]) {
      const result = await sh("deferred-owner", command);
      expect(result.exitCode, command).not.toBe(0);
      expect(result.stdout, command).not.toContain("PROF-MARK");
    }
    expect((await sh("live-owner", `cat ${profile}`)).stdout).toContain("PROF-MARK");
  });

  it("PM-25 DK-24 예약 실행 셸이 STRUCTURE.md 에 덧붙이면 실패하고 바이트가 그대로다 — 소유자는 성공한다", async () => {
    const body = "## Project folders\n\n## Shared folders\n";
    writeFileSync(path.join(f.projectDir, "STRUCTURE.md"), body);
    for (const command of ["echo x >> STRUCTURE.md", "cd . && echo x >> STRUCTURE.md"]) {
      expect((await sh("deferred-owner", command)).exitCode, command).not.toBe(0);
    }
    expect(read("STRUCTURE.md")).toBe(body);
    const owner = await sh("live-owner", `cd ${f.projectDir} && echo x >> STRUCTURE.md`);
    expect(owner.exitCode).toBe(0);
    expect(read("STRUCTURE.md")).toBe(`${body}x\n`);
  });

  it("PM-15 PM-25 DK-26 예약 실행은 기억 파일을 읽지도 못한다 — 셸 cat memory.md 실패", async () => {
    const result = await sh("deferred-owner", "cat memory.md");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("MEMORY");
  });

  // T-1162 stage B / T-1178: the assembly hands the resolver the machine's backend. On both measured backends a
  // scheduled run's shell then has the network; unix sockets outside the sandbox and the narrowed reads stay closed.
  describe("백엔드를 넘긴 예약 실행 셸 (T-1162 단계 B · T-1178)", () => {
    const shOnMachine = (command: string) =>
      runOneShot(
        machineKernel(f.boundary({ trust: "deferred-owner", shellBackend: machineBackend()! }).spec),
        command,
        { cwd: f.projectDir, timeoutMs: 15_000, signal: new AbortController().signal },
      );

    it("PM-25 DK-27 로컬 TCP 요청이 성공하고 서버 접속이 1회다", async () => {
      const result = await shOnMachine(curl());
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("ok");
      expect(connections).toBe(1);
    });

    it("PM-25 DK-28 샌드박스 밖 unix socket 에는 여전히 닿지 못한다(접속 0회)", async () => {
      const sock = `/tmp/sponge-t1162-${process.pid}.sock`;
      let accepted = 0;
      const unixServer = net.createServer((socket) => {
        accepted++;
        socket.resume();
      });
      await new Promise<void>((resolve) => unixServer.listen(sock, resolve));
      try {
        const send = `node -e "const s = require('net').connect('${sock}', () => s.end('leak', () => process.exit(0))); s.on('error', () => process.exit(3))"`;
        const result = await shOnMachine(send);
        expect(result.exitCode).not.toBe(0);
        expect(accepted).toBe(0);
      } finally {
        await new Promise<void>((resolve) => unixServer.close(() => resolve()));
      }
    });

    it("PM-25 DK-29 네트워크가 열려도 memory.md 는 읽지 못한다", async () => {
      const result = await shOnMachine("cat memory.md");
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain("MEMORY");
    });
  });
});
