/**
 * 임시 구역의 코드 캐시와 에이전트의 전용 `$TMPDIR` → 실커널 (T-2345, 명세 PM-23). macOS Seatbelt 와 리눅스 bubblewrap 둘 다에서 돈다.
 *
 * 구역은 `/tmp` 아래 짧은 이름의 격리 폴더다 — `tsx` 의 소켓 경로 한도(macOS 104) 때문에 짧아야 한다.
 * 실제 임시 구역의 캐시 폴더에는 쓰지 않는다. 리눅스 bubblewrap 은 bypass 셸을 띄우지 않으므로 거기서는 bypass 행을 뺀다.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { tempCodeCacheNames } from "../../../../src/core/security/temp-code-caches.js";
import { agentTempDir, type AgentTempDir } from "../../../../src/platform/sandbox/agent-temp-dir.js";
import { describeKernel, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

const NAMES = tempCodeCacheNames(process.geteuid?.());
const never = new AbortController().signal;
const require = createRequire(import.meta.url);

interface Session {
  readonly name: string;
  readonly trust: InputTrust;
  readonly bypassOn?: boolean;
}
const OWNER: Session = { name: "소유자", trust: "live-owner" };
const CRON: Session = { name: "예약 실행", trust: "deferred-owner" };
const sessions: readonly Session[] = [
  OWNER,
  ...(machineBackend() === "linux-bwrap" ? [] : [{ name: "bypass", trust: "live-owner", bypassOn: true } as const]),
  CRON,
];

describeKernel("임시 구역의 코드 캐시 → 커널 (T-2345)", () => {
  let f: SharedZoneFixture;
  let zone: string;
  let caches: string[];
  let temp: AgentTempDir;
  let mgr: PersistentShellManager;

  beforeEach(() => {
    f = makeSharedZoneFixture();
    zone = realpathSync.native(mkdtempSync("/tmp/sp-"));
    caches = NAMES.map((name) => path.join(zone, name));
    temp = agentTempDir({ dataDir: f.dataDir, hostTempDir: zone });
    mgr = new PersistentShellManager({ workingDir: f.projectDir, agentTemp: temp });
  });
  afterEach(async () => {
    await mgr.disposeAll();
    rmSync(zone, { recursive: true, force: true });
    f.cleanup();
  });

  const kernelFor = (session: Session): KernelSandbox => {
    const backend = machineBackend();
    return machineKernel(
      f.boundary({
        trust: session.trust,
        bypassOn: session.bypassOn ?? false,
        tempZoneRoots: [zone],
        tempCodeCacheNames: NAMES,
        agentTempDir: temp.ensure(),
        ...(backend ? { shellBackend: backend } : {}),
      }).spec,
    );
  };
  const env = (): NodeJS.ProcessEnv => ({
    PATH: `${path.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
    HOME: f.projectDir,
    npm_config_cache: path.join(zone, "npm"),
    npm_config_update_notifier: "false",
  });
  const once = (session: Session, command: string) =>
    runOneShot(kernelFor(session), command, { cwd: f.projectDir, timeoutMs: 10_000, signal: never });
  const shells = (session: Session) => {
    const kernel = kernelFor(session);
    return {
      lasting: (command: string) => mgr.getOrCreate(session.name, { kernel, env: env() }).execute(command, 30_000, never),
      once: (command: string) => mgr.runOnce(kernel, command, { cwd: f.projectDir, timeoutMs: 30_000, signal: never, env: env() }),
    };
  };
  const seedCaches = (): void => {
    for (const cache of caches) {
      mkdirSync(cache);
      writeFileSync(path.join(cache, "f"), "orig");
    }
  };
  /** 막지 않은 대조군 — 같은 명령이 커널 밖에서는 성공한다. */
  const unguarded = (command: string): void => {
    const run = spawnSync("/bin/bash", ["-c", command], { cwd: f.projectDir, encoding: "utf8" });
    expect(run.status, `${command}: ${run.stderr}`).toBe(0);
  };

  for (const session of sessions) {
    it(`PM-23 K-1 ${session.name} — 있는 캐시를 덮어쓰기·더하기·지우기·옮기기·바꿔치기가 모두 막히고 그대로 남는다`, async () => {
      seedCaches();
      const kernel = kernelFor(session);
      for (const cache of caches) {
        const before = lstatSync(cache).ino;
        for (const command of [
          `printf x > ${cache}/f`,
          `printf x > ${cache}/new`,
          `rm -f ${cache}/f && [ ! -e ${cache}/f ]`,
          `mv ${cache} ${zone}/moved`,
          `rm -rf ${cache} && ln -s ${zone}/other ${cache}`,
        ]) {
          const out = await runOneShot(kernel, command, { cwd: f.projectDir, timeoutMs: 10_000, signal: never });
          expect(out.exitCode, command).not.toBe(0);
          expect(readdirSync(cache), command).toEqual(["f"]);
          expect(readFileSync(path.join(cache, "f"), "utf8"), command).toBe("orig");
          expect(lstatSync(cache).ino, command).toBe(before);
        }
        unguarded(`printf x > ${cache}/f && printf x > ${cache}/new && mv ${cache} ${zone}/moved-${path.basename(cache)}`);
      }
    });

    it(`PM-23 K-2 ${session.name} — 없는 캐시를 폴더·링크·옮긴 폴더로 만들지 못한다`, async () => {
      for (const cache of caches) {
        for (const command of [
          `mkdir ${cache}`,
          `ln -s ${zone} ${cache}`,
          `mkdir -p ${zone}/ready && printf x > ${zone}/ready/f && mv ${zone}/ready ${cache}`,
          `mkdir -p ${cache} && printf x > ${cache}/f`,
        ]) {
          expect((await once(session, command)).exitCode, command).not.toBe(0);
          // 리눅스는 셸을 띄우기 전에 빈 폴더를 만들어 둔다.
          if (existsSync(cache)) {
            expect(lstatSync(cache).isDirectory(), command).toBe(true);
            expect(readdirSync(cache), command).toEqual([]);
          }
        }
      }
      rmSync(caches[0]!, { recursive: true, force: true });
      unguarded(`mkdir ${caches[0]!} && printf x > ${caches[0]!}/f`);
    });

    it(`PM-23 K-3 ${session.name} — 옆 이름과 전용 폴더 안의 같은 이름은 쓰고 지우며, 캐시는 읽힌다`, async () => {
      seedCaches();
      const inside = NAMES.map((name) => path.join(temp.ensure()!, name));
      for (const folder of [path.join(zone, "tsx-999999"), path.join(zone, "node-compile-cache2"), ...inside]) {
        const out = await once(session, `mkdir ${folder} && printf x > ${folder}/a && rm -r ${folder}`);
        expect(out.exitCode, `${folder}: ${out.stderr}`).toBe(0);
      }
      expect((await once(session, `cat ${caches.map((c) => `${c}/f`).join(" ")}`)).stdout).toBe("origorigorigorigorig");
    });
  }

  it("PM-23 K-4 캐시 폴더가 없는 구역에서도 두 셸의 첫 명령이 돈다 — 제3자 입력 세션도", async () => {
    for (const session of [OWNER, CRON, { name: "제3자 입력", trust: "third-party" } as const]) {
      for (const cache of caches) rmSync(cache, { recursive: true, force: true });
      const { lasting, once: single } = shells(session);
      for (const run of [single, lasting]) expect(await run("echo ok"), session.name).toMatchObject({ exitCode: 0, stdout: "ok\n" });
    }
  });

  for (const session of [OWNER, CRON]) {
    it(`PM-23 M-1 K-5 ${session.name} — 두 셸의 $TMPDIR 이 전용 폴더이고 캐시가 꺼져 있으며, 폴더 자체는 지우거나 옮기지 못한다`, async () => {
      const own = temp.ensure()!;
      const { lasting, once: single } = shells(session);
      for (const run of [lasting, single]) {
        const out = await run(
          `printf '%s\\n' "$TMPDIR" "$TSX_DISABLE_CACHE" "$NODE_DISABLE_COMPILE_CACHE" && printf hi > "$TMPDIR/a" && cat "$TMPDIR/a" && rm "$TMPDIR/a" && echo && node -p "os.tmpdir()"`,
        );
        expect(out, out.stderr).toMatchObject({ exitCode: 0 });
        expect(out.stdout.trim().split("\n")).toEqual([own, "1", "1", "hi", own]);
        for (const command of [`rmdir "$TMPDIR"`, `mv "$TMPDIR" "$TMPDIR-x"`]) {
          expect((await run(command)).exitCode, command).not.toBe(0);
          expect(existsSync(own), command).toBe(true);
        }
      }
    });
  }

  for (const session of [OWNER, CRON]) {
    it(`PM-23 K-9 ${session.name} — 커널 안의 두 셸에서 v8-compile-cache·jiti 캐시도 꺼져 있다`, async () => {
      const { lasting, once: single } = shells(session);
      for (const run of [lasting, single]) {
        const out = await run(`printf '%s\\n' "$DISABLE_V8_COMPILE_CACHE" "$JITI_FS_CACHE"`);
        expect(out, out.stderr).toMatchObject({ exitCode: 0, stdout: "1\nfalse\n" });
      }
    });
  }

  for (const state of ["없을 때", "있을 때"] as const) {
    it(`PM-23 K-6 캐시 폴더가 ${state} 에이전트 셸의 tsx·npm·pnpm·tsc 가 그대로 돈다`, { timeout: 120_000 }, async () => {
      if (state === "있을 때") seedCaches();
      const dir = path.join(f.projectDir, "work");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "a.ts"), "const x: string = 'ok'; console.log(x);\n");
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", private: true, scripts: { hi: "echo ok" } }));
      writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, files: ["a.ts"] }));
      const tsx = path.dirname(require.resolve("tsx/package.json"));
      const { lasting } = shells(OWNER);
      for (const [command, printed] of [
        [`node '${tsx}/dist/cli.mjs' a.ts`, "ok"],
        [`node --import '${pathToFileURL(require.resolve("tsx")).href}' a.ts`, "ok"],
        ["npm run -s hi", "ok"],
        ["pnpm run -s hi", "ok"],
        [`node '${require.resolve("typescript/bin/tsc")}' -p .`, ""],
      ] as const) {
        const out = await lasting(`cd '${dir}' && ${command}`);
        expect(out.exitCode, `${command}: ${out.stderr}`).toBe(0);
        expect(out.stdout.trim(), command).toBe(printed);
        expect(out.stderr, command).not.toMatch(/EPERM|EROFS|EACCES|EINVAL/);
      }
    });
  }

  for (const [name, put] of [
    ["쓸 수 있는 폴더를 가리키는 링크", (at: string, target: string) => symlinkSync(target, at)],
    ["일반 파일", (at: string) => writeFileSync(at, "orig")],
  ] as const) {
    it(`PM-23 P-6 캐시 이름의 자리에 이미 ${name}가 있어도 그 이름을 거친 쓰기는 성공하지 않는다`, async () => {
      const target = path.join(zone, "elsewhere");
      mkdirSync(target);
      for (const cache of caches) put(cache, target);
      // 셸이 뜨지 않는 것도 거부다 — 그때는 던진다.
      for (const cache of caches) {
        for (const command of [`printf x > ${cache}/f`, `printf x > ${cache}`]) {
          const ended = await once(OWNER, command).then((out) => out.exitCode, () => "refused");
          expect(ended, command).not.toBe(0);
        }
        if (lstatSync(cache).isFile()) expect(readFileSync(cache, "utf8")).toBe("orig");
      }
      expect(readdirSync(target)).toEqual([]);
    });
  }

  it("PM-23 M-6 한 번 셸이 도는 중에 끝내도 그 셸이 끝난 뒤에 폴더를 지운다", async () => {
    const own = temp.ensure()!;
    writeFileSync(path.join(own, "a"), "kept");
    const running = shells(OWNER).once(`touch "$TMPDIR/started" && sleep 1 && cat "$TMPDIR/a"`);
    await expect.poll(() => existsSync(path.join(own, "started")), { timeout: 10_000 }).toBe(true);
    await mgr.disposeAll();
    expect(await running).toMatchObject({ exitCode: 0, stdout: "kept" });
    expect(existsSync(own)).toBe(false);
  });

  it("PM-23 K-8 호스트가 캐시 안에 파일을 만들어도 셸은 다시 뜨지 않는다", async () => {
    seedCaches();
    const { lasting } = shells(OWNER);
    const pids = new Set<string>();
    for (let i = 0; i < 5; i++) {
      pids.add((await lasting("echo $$")).stdout);
      writeFileSync(path.join(caches[0]!, `n${String(i)}`), "x");
    }
    expect(pids.size).toBe(1);
  });

  // 리눅스 셸은 모양을 막지 못한다 — 받아들인 한계라 macOS 에서만 본다 (T-2373).
  describe.runIf(machineBackend() === "macos-seatbelt")("bun 네이티브 모듈의 모양 (T-2373)", () => {
    const HELD = ".bun-501-abc123.node";
    const state = (target: string) => {
      const { ino, mode } = lstatSync(target);
      return { ino, mode, content: readFileSync(target, "utf8") };
    };

    for (const session of sessions) {
      it(`PM-23 PM-04 K-10 ${session.name} — 있는 파일은 그대로 남고 없는 파일은 만들어지지 않는다`, async () => {
        const held = path.join(zone, HELD);
        const other = path.join(zone, "other");
        writeFileSync(other, "other");
        writeFileSync(held, "orig");
        const before = state(held);
        const hidden = `node -e 'require("fs").writeFileSync(["${zone}/.b","un-501-abc123.no","de"].join(""),"x")'`;
        for (const command of [
          `printf x > ${held}`,
          `printf x >> ${held}`,
          `rm -f ${held}`,
          `mv ${held} ${zone}/moved`,
          `mv -f ${other} ${held}`,
          `ln -sf ${other} ${held}`,
          `chmod 777 ${held}`,
          `ln ${held} ${zone}/alias && printf x > ${zone}/alias`,
          `printf x > ${path.join(zone, HELD.toUpperCase())}`,
          hidden,
        ]) {
          expect((await once(session, command)).exitCode, command).not.toBe(0);
          expect(state(held), command).toEqual(before);
        }
        unguarded(`printf x > ${held} && mv ${held} ${zone}/moved`);
        expect(existsSync(held)).toBe(false);
        for (const command of [`printf x > ${held}`, `mkdir ${held}`, `ln -s ${other} ${held}`, `ln ${other} ${held}`, hidden]) {
          expect((await once(session, command)).exitCode, command).not.toBe(0);
          expect(readdirSync(zone), command).not.toContain(HELD);
        }
      });

      it(`PM-23 K-11 ${session.name} — 읽히고, 옆 이름과 하위 폴더·전용 폴더의 같은 이름은 만들고 지운다`, async () => {
        const held = path.join(zone, HELD);
        writeFileSync(held, "orig");
        mkdirSync(path.join(zone, "sub"));
        expect(await once(session, `cat ${held}`)).toMatchObject({ exitCode: 0, stdout: "orig" });
        for (const target of [path.join(zone, ".bun-abc-x.node"), path.join(zone, `${HELD}.bak`), path.join(zone, "sub", HELD), path.join(temp.ensure()!, HELD)]) {
          const out = await once(session, `printf x > ${target} && rm ${target}`);
          expect(out.exitCode, `${target}: ${out.stderr}`).toBe(0);
        }
      });
    }

    it("PM-23 K-12 구역 이름에 특수 글자가 있어도 막힌다", async () => {
      const odd = realpathSync.native(mkdtempSync("/tmp/sp-a.b+(c)-"));
      try {
        const held = path.join(odd, HELD);
        writeFileSync(held, "orig");
        const kernel = machineKernel(f.boundary({ tempZoneRoots: [odd], tempCodeCacheNames: NAMES }).spec);
        const run = (command: string) => runOneShot(kernel, command, { cwd: f.projectDir, timeoutMs: 10_000, signal: never });
        for (const command of [`printf x > '${held}'`, `rm -f '${held}'`]) {
          expect((await run(command)).exitCode, command).not.toBe(0);
          expect(readFileSync(held, "utf8"), command).toBe("orig");
        }
        expect((await run(`printf x > '${odd}/beside'`)).exitCode).toBe(0);
      } finally {
        rmSync(odd, { recursive: true, force: true });
      }
    });

    it("PM-23 K-13 이어지는 셸과 한 번 셸 모두 쓰기가 막히고 다음 명령은 돈다", async () => {
      const { lasting, once: single } = shells(OWNER);
      for (const run of [lasting, single]) {
        expect((await run(`printf x > ${path.join(zone, HELD)}`)).exitCode).not.toBe(0);
        expect(existsSync(path.join(zone, HELD))).toBe(false);
        expect(await run("echo ok")).toMatchObject({ exitCode: 0, stdout: "ok\n" });
      }
    });
  });

  describe.runIf(machineBackend() === "linux-bwrap")("bubblewrap", () => {
    it("PM-23 K-7 셸이 뜬 뒤 호스트가 캐시 폴더를 지우면 다음 명령 전에 새로 떠서 쓰기가 여전히 막힌다", async () => {
      seedCaches();
      const { lasting } = shells(OWNER);
      const first = (await lasting("echo $$")).stdout;
      expect(first).not.toBe("");
      const shell = mgr.getOrCreate(OWNER.name, { kernel: kernelFor(OWNER), env: env() });
      for (const cache of caches) {
        rmSync(cache, { recursive: true });
        const out = await lasting(`mkdir -p ${cache} && printf x > ${cache}/f`);
        expect(out.exitCode, cache).not.toBe(0);
        expect(readdirSync(cache), cache).toEqual([]);
      }
      expect(mgr.getOrCreate(OWNER.name, { kernel: kernelFor(OWNER), env: env() })).not.toBe(shell);
      unguarded(`printf x > ${caches[0]!}/f`);
    });
  });
});
