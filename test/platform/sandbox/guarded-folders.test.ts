/**
 * bubblewrap 셸이 떠 있는 동안 호스트가 막힌 폴더를 지우거나 바꾸면 셸을 다시 띄워야 한다 (T-2345, 설계 D4).
 * 가짜 bwrap 을 넣어 macOS 에서도 돈다 — 실제 마운트가 떨어지는 것은 `temp-code-cache-kernel.test.ts` K-7 이 본다.
 */
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSandboxed } from "../../../src/platform/sandbox/spawn-sandboxed.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

describe("platform/sandbox/spawn-sandboxed — 막힌 폴더의 교체", () => {
  let root: string;
  let cache: string;
  beforeEach(() => {
    root = realpathSync.native(makeTempDir("sponge-guard-"));
    cache = path.join(root, "node-compile-cache");
  });
  afterEach(() => {
    chmodSync(root, 0o700);
    cleanupDir(root);
  });

  const start = () => {
    const spawnFn = vi.fn((_command: string, _args: readonly string[], options: { stdio: unknown[] }) => {
      const stdio = options.stdio.map((slot) => (slot === "pipe" ? new PassThrough() : null));
      return Object.assign(new EventEmitter(), {
        stdio, stdin: stdio[0], stdout: stdio[1], stderr: stdio[2], pid: 999_999, exitCode: null, signalCode: null, kill: () => true,
      });
    });
    const started = spawnSandboxed(
      {
        backend: "linux-bwrap",
        tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" },
        launchFilesDir: tmpdir(),
        spec: makeSandboxSpec({ writePaths: [root], denyWritePaths: [cache] }),
      },
      ["/bin/true"],
      { cwd: root, env: {}, stdin: "ignore", arch: "x64", timer: { awakeTimeout: () => () => undefined }, spawnFn: spawnFn as never },
    );
    return { started, spawnFn };
  };
  const isStaleAfter = (change: () => void): boolean => {
    const { started } = start();
    if (!started.ok) throw started.error;
    expect(existsSync(cache)).toBe(true);
    expect(started.process.isStale()).toBe(false);
    change();
    return started.process.isStale();
  };

  for (const [name, change] of [
    ["지움", () => rmSync(cache, { recursive: true })],
    ["다른 폴더로 바꿈", () => { mkdirSync(path.join(root, "new")); rmSync(cache, { recursive: true }); renameSync(path.join(root, "new"), cache); }],
    ["링크로 바꿈", () => { renameSync(cache, `${cache}.old`); symlinkSync(`${cache}.old`, cache); }],
  ] as const) {
    it(`PM-23 P-4 호스트가 폴더를 ${name} — 낡은 것으로 본다`, () => expect(isStaleAfter(change)).toBe(true));
  }

  it("P-5 폴더 안이나 옆이 바뀐 것은 까닭이 되지 않는다", () => {
    expect(
      isStaleAfter(() => {
        writeFileSync(path.join(cache, "f"), "1");
        writeFileSync(path.join(cache, "f"), "2");
        rmSync(path.join(cache, "f"));
        writeFileSync(path.join(root, "side"), "x");
        utimesSync(cache, 1, 1);
      }),
    ).toBe(false);
  });

  it.skipIf(process.geteuid?.() === 0)("P-3 빈 폴더를 만들 수 없으면 아무것도 띄우지 않고 오류를 돌려준다", () => {
    chmodSync(root, 0o500);
    const { started, spawnFn } = start();
    expect(started.ok).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
