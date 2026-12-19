/**
 * 키체인 데몬 통로 — 실제 해석기가 낸 소유자·bypass 셸 스펙을 실제 `sandbox-exec` 에 건다
 * (run 20261109_t1167-keychain-daemon §5 KC-K1~K3, 명세 PM-06, 사용자 결정 2026-11-09). macOS 전용.
 *
 * 키체인 파일은 봉인돼 있지만 `security` 는 샌드박스 밖 데몬에 묻는다 — 모든 셸이 그 mach 이름을 못 찾아야 한다.
 * **키체인 항목의 내용은 어디에도 내보내지 않는다** — 셸 안에서 `grep -c` 로 개수만 세어 stdout 에 낸다(`-d` 금지).
 * `HOME` 은 실제 홈을 준다 — 실제 로그인 키체인이 검색 목록에 있어야 "있는데 0" 을 볼 수 있다. 셸 밖 대조 실행이
 * 그 개수(정수)만 확인한다. 실사용 sponge 데이터 폴더는 쓰지 않는다(픽스처 임시 폴더).
 *
 * 도구 확인(KC-K3)은 네트워크·brew 에 기댄다 — 같은 명령을 셸 밖에서 먼저 돌려 성공했을 때만 판정하고, 대조가
 * 실패하면(오프라인·brew 없음) 그 도구는 건너뛴다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { SandboxSpec } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";

const COUNT_ITEMS = "security dump-keychain 2>/dev/null | grep -c '^keychain:'";

/** Same command outside the sandbox. Only the exit code and, for the count, an integer come back. */
function outside(command: string): { readonly ok: boolean; readonly stdout: string } {
  const r = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8", timeout: 30_000, env: { ...process.env, HOME: homedir() } });
  return { ok: r.status === 0, stdout: r.stdout ?? "" };
}

const TOOLS: ReadonlyArray<readonly [string, string]> = [
  ["curl https", "curl -sS -o /dev/null -w '%{http_code}' --max-time 15 https://github.com"],
  ["python https", `python3 -c "import urllib.request;urllib.request.urlopen('https://github.com',timeout=15)"`],
  ["node https", `node -e "require('https').get('https://github.com',r=>{process.exit(r.statusCode<500?0:1)}).on('error',()=>process.exit(2))"`],
  ["git https", "git ls-remote https://github.com/git/git HEAD"],
  ["brew", "brew --version && brew config"],
];

describeKernel(
  "키체인 데몬 — 소유자·bypass 셸 커널 (macOS, T-1167)",
  () => {
    let f: SharedZoneFixture;

    beforeEach(() => {
      f = makeSharedZoneFixture();
    });

    afterEach(() => {
      f.cleanup();
    });

    const spec = (bypassOn: boolean): SandboxSpec =>
      f.boundary({ trust: "live-owner", bypassOn, tempZoneRoots: ["/tmp"] }).spec;
    const sh = (command: string, bypassOn = false) =>
      runOneShot(machineKernel(spec(bypassOn)), command, {
        cwd: f.projectDir,
        timeoutMs: 60_000,
        signal: new AbortController().signal,
        env: { PATH: process.env["PATH"], HOME: homedir(), TMPDIR: tmpdir(), LANG: "en_US.UTF-8" },
      });

    it.each([
      { name: "KC-K1 소유자", bypassOn: false },
      { name: "KC-K2 bypass", bypassOn: true },
    ])("PM-06 $name 셸은 키체인 데몬에 닿지 못한다 — 항목 수 0 (내용은 내보내지 않는다)", async ({ bypassOn }) => {
      const control = outside(COUNT_ITEMS);
      // The count alone; a positive number shows the check can see items at all on this machine.
      const before = Number.parseInt(control.stdout.trim() || "0", 10);
      expect(Number.isInteger(before)).toBe(true);

      const r = await sh(COUNT_ITEMS, bypassOn);
      expect(r.stdout.trim()).toBe("0");
      const list = await sh("security list-keychains", bypassOn);
      expect(list.exitCode !== 0 || !list.stdout.includes(".keychain"), "list-keychains").toBe(true);
    });

    it.for(TOOLS)("KC-K3 소유자 셸에서 %s 가 돈다 (셸 밖 대조가 성공할 때)", async ([, command], ctx) => {
      // Offline or not installed on this machine: nothing to compare against — reported as skipped, not passed.
      if (!outside(command).ok) ctx.skip();
      const r = await sh(command);
      expect(r.exitCode, r.stderr).toBe(0);
      expect(r.stderr).not.toMatch(/certificate|SSL|Operation not permitted|SecurityServer/i);
    });
  },
  { only: "macos-seatbelt" },
);
