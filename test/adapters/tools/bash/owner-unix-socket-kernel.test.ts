/**
 * 소유자 대화 셸의 unix 소켓 → 커널 (명세 PM-04·PM-06·PM-14, T-2360, run 20261227_owner-shell-unix-socket §5).
 * 실제 해석기가 낸 스펙을 실제 `sandbox-exec` 에 건다. macOS 전용 — 리눅스의 소유자 셸은 아직 막지 않는다.
 *
 * 소켓 서버는 이 테스트가 샌드박스 밖에서 띄우고 접속을 센다. 막힘은 `EPERM` 으로만 판정하고(소켓이 없거나 `node` 를 못
 * 찾은 것은 실패다), 끝에 샌드박스 밖에서 같은 소켓에 연결해 접속이 느는 것으로 서버가 살아 있었음을 확인한다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";

const SESSIONS = [
  ["소유자", false],
  ["bypass", true],
] as const;

describeKernel("소유자 셸의 unix 소켓 — 커널 (macOS, T-2360)", () => {
  let f: SharedZoneFixture;
  /** 짧은 이름의 바로가기를 두는 폴더 — unix 소켓 경로는 104바이트를 넘지 못한다. 커널은 실제 경로로 판정한다. */
  let links: string;
  let zone: string;
  let outside: string;
  let sealed: string;
  let accepted: number;
  let servers: net.Server[];
  let manager: PersistentShellManager | undefined;

  beforeEach(() => {
    f = makeSharedZoneFixture();
    links = mkdtempSync(path.join(realpathSync.native("/tmp"), "sus-"));
    zone = path.join(f.tmp, "zone");
    outside = path.join(f.tmp, "outside");
    sealed = path.join(f.homeDir, ".docker");
    for (const dir of [path.join(zone, "agent"), outside, sealed]) mkdirSync(dir, { recursive: true });
    accepted = 0;
    servers = [];
  });

  afterEach(async () => {
    await manager?.disposeAll();
    manager = undefined;
    for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(links, { recursive: true, force: true });
    f.cleanup();
  });

  /** `dir` 의 짧은 바로가기. 같은 폴더를 다시 부르면 같은 이름이다. */
  const short = (dir: string): string => {
    const link = path.join(links, path.basename(dir).replace(".", "")[0]!);
    if (!existsSync(link)) symlinkSync(dir, link);
    return link;
  };

  /** 샌드박스 밖 서버가 `dir/s` 에서 듣는다. 돌려주는 값은 연결할 때 쓸 짧은 경로. */
  const listen = async (dir: string): Promise<string> => {
    const server = net.createServer((socket) => {
      accepted++;
      socket.on("error", () => undefined);
      socket.end();
    });
    servers.push(server);
    const at = path.join(short(dir), "s");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(at, resolve);
    });
    return at;
  };

  /** 대조 — 샌드박스 밖에서는 닿는다. 지금까지 셸에서 온 접속이 0 이었음도 함께 본다. */
  const expectOnlyOutsideReaches = async (at: string): Promise<void> => {
    expect(accepted, "셸에서 온 접속").toBe(0);
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(at, () => socket.end());
      socket.on("error", reject);
      socket.on("close", () => resolve());
      socket.resume();
    });
    expect(accepted, "샌드박스 밖에서 온 접속").toBe(1);
  };

  type BoundaryOptions = NonNullable<Parameters<SharedZoneFixture["boundary"]>[0]>;
  const kernel = (bypassOn = false, options: BoundaryOptions = {}): KernelSandbox =>
    machineKernel(f.boundary({ trust: "live-owner", bypassOn, tempZoneRoots: [zone], agentTempDir: path.join(zone, "agent"), ...options }).spec);
  const run = (k: KernelSandbox, command: string) =>
    runOneShot(k, command, { cwd: f.projectDir, timeoutMs: 15_000, signal: new AbortController().signal });
  const connect = (at: string): string =>
    `node -e "require('net').connect('${at}', () => { console.log('CONNECTED'); process.exit(0); }).on('error', (e) => { console.log(e.code); process.exit(3); })"`;

  it("PM-04 OS-1 소유자 한 번 셸은 임시 구역의 소켓에 닿지 못한다", async () => {
    const at = await listen(zone);
    expect((await run(kernel(), connect(at))).stdout.trim()).toBe("EPERM");
    await expectOnlyOutsideReaches(at);
  });

  it.each(SESSIONS)("PM-04 PM-14 OS-2 %s 셸은 승인하지 않은 밖 폴더의 소켓에 닿지 못한다", async (_name, bypassOn) => {
    const at = await listen(outside);
    expect((await run(kernel(bypassOn), connect(at))).stdout.trim()).toBe("EPERM");
    await expectOnlyOutsideReaches(at);
  });

  it.each(SESSIONS)("PM-06 PM-14 OS-3 %s 셸은 봉인 폴더의 소켓에 닿지 못한다", async (_name, bypassOn) => {
    const k = kernel(bypassOn);
    expect(k.spec.denyReadPaths).toContain(sealed);
    const at = await listen(sealed);
    expect((await run(k, connect(at))).stdout.trim()).toBe("EPERM");
    await expectOnlyOutsideReaches(at);
  });

  it.each(SESSIONS)("PM-04 PM-14 OS-4 %s 이어지는 셸도 두 번 다 닿지 못하고, 셸은 살아 있다", async (_name, bypassOn) => {
    const at = await listen(zone);
    manager = new PersistentShellManager({ workingDir: f.projectDir });
    const shell = manager.getOrCreate("os4", { workingDir: f.projectDir, kernel: kernel(bypassOn) });
    const execute = async (command: string): Promise<string> =>
      (await shell.execute(command, 15_000, new AbortController().signal)).stdout.trim();
    expect(await execute(connect(at))).toBe("EPERM");
    expect(await execute(connect(at))).toBe("EPERM");
    expect(await execute("echo alive")).toBe("alive");
    await expectOnlyOutsideReaches(at);
  }, 40_000);

  it("PM-14 OS-5 bypass 셸에서도 이름 조회는 된다", async () => {
    // `dns-sd` 는 해석기 데몬에 직접 묻는다(DK-16 과 같은 방법). 결과를 계속 내므로 잠깐 뒤 끈다.
    const asked = await run(kernel(true), "/usr/bin/dns-sd -G v4 localhost 2>&1 & p=$!; sleep 1.5; kill $p 2>/dev/null; wait $p 2>/dev/null; true");
    expect(asked.stdout).not.toContain("Service Not Running");
    expect(asked.stdout).toMatch(/\bAdd\b.*localhost/);
  });

  it.each([
    ["프로젝트 폴더", () => f.projectDir],
    ["에이전트의 $TMPDIR", () => path.join(zone, "agent")],
  ])("PM-04 OS-6 임시 구역의 소켓을 %s 로 옮겨도 닿지 못한다", async (_name, target) => {
    const at = await listen(zone);
    const moved = path.join(target(), "m");
    const result = await run(kernel(), `mv '${at}' '${moved}' && echo MOVED; ${connect(path.join(short(target()), "m"))}`);
    expect(result.stdout.trim().split("\n")).toEqual(["MOVED", "EPERM"]);
    expect(lstatSync(moved).isSocket()).toBe(true);
    await expectOnlyOutsideReaches(path.join(short(target()), "m"));
  });

  it("OS-7 소유자 셸의 로컬 TCP 연결은 그대로 된다", async () => {
    let tcp = 0;
    const server = net.createServer((socket) => {
      tcp++;
      socket.on("error", () => undefined);
      socket.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const result = await run(kernel(), `node -e "require('net').connect(${port}, '127.0.0.1', () => { console.log('CONNECTED'); process.exit(0); })"`);
    expect(result.stdout.trim()).toBe("CONNECTED");
    expect(tcp).toBe(1);
  });

  it("PM-14 OS-8 bypass 셸의 밖 폴더 쓰기는 그대로 된다", async () => {
    const target = path.join(outside, "note.txt");
    expect((await run(kernel(true), `printf ok > '${target}'`)).exitCode).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("ok");
  });

  it("PM-04 OS-9 밖 폴더의 쓰기 승인은 그 폴더의 소켓을 열지 않는다", async () => {
    const k = kernel(false, { sessionGrants: [{ path: outside, mode: "write" }] });
    expect(k.spec.writePaths).toContain(outside);
    const at = await listen(outside);
    expect((await run(k, connect(at))).stdout.trim()).toBe("EPERM");
    await expectOnlyOutsideReaches(at);
  });

  it("OS-12 node 가 자식 프로세스와 IPC 로 주고받는 것은 그대로 된다", async () => {
    const child = "process.on('message', (m) => { process.send(m + '-pong'); process.disconnect(); })";
    const parent = `const c = require('child_process').spawn(process.execPath, ['-e', process.env.CHILD], { stdio: ['pipe', 'pipe', 'inherit', 'ipc'] }); c.on('message', (m) => console.log(m)); c.send('ping');`;
    const result = await run(kernel(), `CHILD="${child}" node -e "${parent}"`);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("ping-pong");
  });
}, { only: "macos-seatbelt" });
