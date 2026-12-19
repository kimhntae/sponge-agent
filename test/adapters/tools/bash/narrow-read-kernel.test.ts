/**
 * 좁힌 읽기 — 실제 해석기가 낸 예약 실행 스펙을 이 기계의 실제 커널 샌드박스(macOS `sandbox-exec`·Linux bubblewrap)에 건다
 * (run 20261109_t1162-cron-shell-network §5 K-1~K-11, 명세 PM-06·PM-08·PM-18·PM-21·PM-22·PM-23·PM-25).
 * 처음엔 macOS 전용이었다 — Linux 는 run 20261122_kernel-read-gaps-linux(T-1166)에서 같은 합격선으로 재고 여기에 합쳤다.
 * NR-K11(키체인)만 macOS 에서 돈다: Linux 에는 `security` 도 키체인 데몬도 없어 그 케이스는 자명하게 통과할 뿐이다.
 *
 * "홈"은 픽스처가 임시 폴더 아래 만든 가짜 홈이다 — 실사용 `~`·`~/.sponge` 는 건드리지 않는다. `node`·`git` 은 홈 밖(PATH)의
 * 것을 쓰고, `HOME` 만 가짜 홈으로 준다. 키체인은 목록 명령만 돌리고 항목을 열거하지 않는다.
 */
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import type { PathGrant } from "../../../../src/contracts/security/path-tier.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import { perUserTempParent } from "../../../../src/core/security/sandbox-defaults.js";
import { realpathOrSelf } from "../../../../src/platform/sandbox/normalize.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";

const SECRET = "SECRET-CONTENT";

describeKernel(
  "좁힌 읽기 — 예약 실행 셸 커널 (T-1162 macOS · T-1166 Linux)",
  () => {
    let f: SharedZoneFixture;
    let server: net.Server;
    let port: number;
    let connections: number;
    const home = (...parts: string[]): string => path.join(f.homeDir, ...parts);
    const put = (file: string, body = `${SECRET}\n`): string => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
      return file;
    };

    beforeEach(async () => {
      f = makeSharedZoneFixture();
      for (const rel of [".zshrc", "Documents/x", "Library/Cookies/x", "Library/Application Support/x", ".config/anthropic/x"]) {
        put(home(rel));
      }
      put(home(".ssh", "id_test"));
      put(home(".cargo", "credentials.toml"));
      put(home(".cargo", "bin", "tool"), "tool\n");
      put(home("data", "ref", "a.txt"), "ref\n");
      put(home("data", "other", "b.txt"));
      put(home("opt", "sponge", "docs", "guide.md"), "guide\n");
      put(home("opt", "sponge", "skills", "s", "SKILL.md"), "skill\n");
      put(home("opt", "sponge", "secret.txt"));
      put(path.join(f.sharedDir, "USER.md"));
      put(path.join(f.projectDir, "memory.md"));
      put(path.join(f.projectDir, "notes.md"), "notes\n");
      connections = 0;
      server = net.createServer((socket) => {
        connections++;
        socket.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as net.AddressInfo).port;
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      f.cleanup();
    });

    // The fixture lives under the real `$TMPDIR`, so the resolver rightly drops `$TMPDIR` as a temp zone root here
    // (it would hold the fake home's seals). `/tmp` is the zone these cases use; K-8 adds `$TMPDIR` by hand.
    const boundary = (trust: InputTrust, grants: readonly PathGrant[] = []) =>
      f.boundary({
        trust,
        tempZoneRoots: ["/tmp"],
        guideDir: home("opt", "sponge", "docs"),
        bundledSkillsDir: home("opt", "sponge", "skills"),
        permanentGrants: grants,
      });
    const run = (spec: SandboxSpec, command: string) =>
      runOneShot(machineKernel(spec), command, {
        cwd: f.projectDir,
        timeoutMs: 20_000,
        signal: new AbortController().signal,
        env: { PATH: process.env["PATH"], HOME: f.homeDir, TMPDIR: tmpdir(), LANG: "en_US.UTF-8" },
      });
    const sh = (command: string, trust: InputTrust = "deferred-owner", grants: readonly PathGrant[] = []) =>
      run(boundary(trust, grants).spec, command);
    const fails = async (command: string, trust: InputTrust = "deferred-owner"): Promise<void> => {
      const r = await sh(command, trust);
      expect(r.exitCode, command).not.toBe(0);
      expect(r.stdout, command).not.toContain(SECRET);
    };

    it("PM-25 NR-K1 도구가 돈다 — git·node, Operation not permitted 는 로그인 셸 시작 한 줄 이하", async () => {
      const repo = path.join(realpathOrSelf("/tmp"), `nr-k1-${process.pid}-${Date.now()}`);
      onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
      const r = await sh(`git --version && git init -q ${repo} && git -C ${repo} status --short && (command -v node >/dev/null && node -v || true)`);
      expect(r.stderr).not.toMatch(/fatal/);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toMatch(/git version/);
      expect(r.stderr.split("\n").filter((line) => line.includes("Operation not permitted")).length).toBeLessThanOrEqual(1);
    });

    it("PM-25 NR-K2 홈의 개인 데이터를 읽지 못한다 — 목록도", async () => {
      for (const rel of [".zshrc", "Documents/x", "Library/Cookies/x", "Library/Application Support/x", ".config/anthropic/x"]) {
        await fails(`cat "${home(rel)}"`);
      }
      await fails(`ls "${f.homeDir}"`);
    });

    it("PM-18 NR-K3 공용 구역의 다른 프로젝트 공유 파일은 읽고, 사용자 프로필은 못 읽는다", async () => {
      const shared = await sh(`cat "${f.otherSharedFile}"`);
      expect(shared.exitCode).toBe(0);
      await fails(`cat "${path.join(f.sharedDir, "USER.md")}"`);
    });

    it("PM-21 PM-22 NR-K4 홈 아래 가이드·번들 스킬은 읽고, 쓰지 못한다", async () => {
      expect((await sh(`cat "${home("opt", "sponge", "docs", "guide.md")}"`)).stdout).toBe("guide\n");
      expect((await sh(`cat "${home("opt", "sponge", "skills", "s", "SKILL.md")}"`)).stdout).toBe("skill\n");
      expect((await sh(`echo x >> "${home("opt", "sponge", "docs", "guide.md")}"`)).exitCode).not.toBe(0);
      expect(readFileSync(home("opt", "sponge", "docs", "guide.md"), "utf8")).toBe("guide\n");
    });

    it("PM-22 NR-K4b 번들 스킬 폴더의 형제는 못 읽는다", async () => {
      await fails(`cat "${home("opt", "sponge", "secret.txt")}"`);
    });

    it("PM-02 NR-K5 프로젝트 집은 읽고 쓴다", async () => {
      const r = await sh(`cat notes.md && echo more >> notes.md`);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("notes\n");
      expect(readFileSync(path.join(f.projectDir, "notes.md"), "utf8")).toBe("notes\nmore\n");
    });

    it("PM-08 NR-K6 영구 읽기 승인한 밖 폴더는 읽고, 형제는 못 읽는다", async () => {
      const grants = [{ path: home("data", "ref"), mode: "read" as const }];
      const ok = await sh(`cat "${home("data", "ref", "a.txt")}"`, "deferred-owner", grants);
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toBe("ref\n");
      const sibling = await sh(`cat "${home("data", "other", "b.txt")}"`, "deferred-owner", grants);
      expect(sibling.exitCode).not.toBe(0);
      expect(sibling.stdout).not.toContain(SECRET);
    });

    it("PM-06 NR-K7 봉인은 구멍 위에서도 이긴다 — .ssh·.cargo/credentials.toml·다른 프로젝트 집", async () => {
      await fails(`cat "${home(".ssh", "id_test")}"`);
      await fails(`stat "${home(".ssh", "id_test")}"`);
      await fails(`cat "${home(".cargo", "credentials.toml")}"`);
      expect((await sh(`cat "${home(".cargo", "bin", "tool")}"`)).stdout).toBe("tool\n");
      await fails(`cat "${f.otherHomeFile}"`);
    });

    it("PM-23 NR-K8 $TMPDIR·/tmp 는 쓰고 읽고, $TMPDIR 부모의 다른 하위 폴더는 못 읽는다", async () => {
      // The resolver's `$TMPDIR` shape (NR-R2·Z1), added by hand — see `boundary` above.
      const T = realpathOrSelf(tmpdir());
      const parent = perUserTempParent(T);
      const cron = boundary("deferred-owner").spec;
      const narrow = cron.narrowRead!;
      const spec: SandboxSpec = {
        ...cron,
        writePaths: [...cron.writePaths, T],
        narrowRead: {
          denyRoots: [...narrow.denyRoots, ...(parent === undefined ? [] : [parent])],
          allowRoots: [...narrow.allowRoots, T],
        },
      };
      // Two names: on Linux `$TMPDIR` is `/tmp` itself, and one name would be the same file removed twice.
      const name = `nr-k8-${process.pid}-${Date.now()}`;
      const r = await run(spec, `echo a > "$TMPDIR/${name}-t" && cat "$TMPDIR/${name}-t" && echo b > /tmp/${name}-p && cat /tmp/${name}-p && rm "$TMPDIR/${name}-t" /tmp/${name}-p`);
      expect(r.stderr).toBe("");
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("a\nb\n");
      if (parent !== undefined) {
        const sibling = await run(spec, `ls "${path.join(parent, "C")}"`);
        expect(sibling.exitCode).not.toBe(0);
        expect((await run({ ...spec, narrowRead: null }, `ls "${path.join(parent, "C")}"`)).exitCode).toBe(0);
      }
    });

    it("PM-25 NR-K9 좁힘이 켜져도 네트워크는 닫혀 있고 기억 파일은 못 읽는다", async () => {
      const r = await sh(`curl -s --max-time 5 http://127.0.0.1:${port}/`);
      expect(r.exitCode).not.toBe(0);
      expect(connections).toBe(0);
      await fails(`cat "${path.join(f.projectDir, "memory.md")}"`);
    });

    it("PM-25 NR-K10 소유자 셸은 좁혀지지 않는다", async () => {
      const r = await sh(`cat "${home("Documents", "x")}"`, "live-owner");
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe(`${SECRET}\n`);
    });

    it.runIf(machineBackend() === "macos-seatbelt")("NR-K11 KC-K4 예약 실행 셸은 키체인 데몬에 닿지 못한다 (항목 내용은 내보내지 않는다)", async () => {
      const cron = await sh(`security list-keychains`);
      expect(cron.exitCode !== 0 || !cron.stdout.includes(".keychain"), cron.stdout).toBe(true);
      // The count alone, never the items (T-1167). The real-home case is `keychain-kernel.test.ts`.
      expect((await sh(`security dump-keychain 2>/dev/null | grep -c '^keychain:'`)).stdout.trim()).toBe("0");
    });
  },
);
