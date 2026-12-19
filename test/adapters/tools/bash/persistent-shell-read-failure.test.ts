// T-543 C14 — 셸이 명령 결과 파일(status·out·err)을 읽지 못할 때.
// fs 읽기 실패를 주입하려고 node:fs 를 vi.mock 하므로 실제 fs 를 쓰는 persistent-shell.test.ts 와 파일을 나눈다.
import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { tmpdir } from "node:os";

/** basename → 주입할 오류 코드. 셸 임시 폴더(sponge-shell-*) 안의 그 파일 읽기만 실패시킨다. */
const failures = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((...args: Parameters<typeof original.readFileSync>) => {
    const target = args[0];
    if (typeof target === "string" && path.basename(path.dirname(target)).startsWith("sponge-shell-")) {
      const code = failures.get(path.basename(target));
      if (code !== undefined) {
        throw Object.assign(new Error(`${code}: injected read failure, open '${target}'`), { code });
      }
    }
    return original.readFileSync(...args);
  }) as typeof original.readFileSync;
  return { ...original, readFileSync, default: { ...original, readFileSync } };
});

const { PersistentShell } = await import("../../../../src/adapters/tools/bash/persistent-shell.js");
const { InMemoryStructuredLogger } = await import("../../../../src/platform/observability/structured-logger.js");
const { fakeShellSandbox } = await import("../../../helpers/fake-kernel.js");

const never = new AbortController().signal;

describe("PersistentShell — 결과 파일 읽기 실패 (T-543)", () => {
  let shell: InstanceType<typeof PersistentShell> | undefined;

  afterEach(async () => {
    failures.clear();
    await shell?.dispose();
    shell = undefined;
  });

  /** 셸을 띄우고 첫 명령을 한 번 돌려 둔다 — 기동 단계도 결과 파일을 읽으므로, 주입은 그 뒤에 건다. */
  async function makeShell() {
    const logger = new InMemoryStructuredLogger();
    const s = new PersistentShell({ ...fakeShellSandbox(), workingDir: tmpdir(), logger });
    shell = s;
    await s.execute("true", 5000, never);
    const unreadable = () => logger.snapshot().filter((e) => e.event === "bash.shell.output_unreadable");
    expect(unreadable()).toHaveLength(0);
    return { shell: s, unreadable };
  }

  it("C14-2: stdout 읽기만 실패하면 resolve 하고 stdout 자리에 표시, stderr 는 실제 값", async () => {
    const { shell, unreadable } = await makeShell();
    failures.set("out", "EACCES");

    const r = await shell.execute("echo out; echo err >&2; (exit 3)", 5000, never);
    expect(r.exitCode).toBe(3);
    expect(r.stdout).toContain("[output unreadable: EACCES]");
    expect(r.stderr.trim()).toBe("err");
    const events = unreadable();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", stream: "stdout", code: "EACCES" });
  });

  it("C14-2b: stderr 읽기만 실패하면 stderr 자리에 표시하고 stream: stderr 로 남긴다", async () => {
    const { shell, unreadable } = await makeShell();
    failures.set("err", "EIO");

    const r = await shell.execute("echo out; echo err >&2", 5000, never);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("out");
    expect(r.stderr).toContain("[output unreadable: EIO]");
    const events = unreadable();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: "warn", stream: "stderr", code: "EIO" });
  });

  it("C14-3: status 읽기가 실패하면 reject 하고 원래 오류 코드를 보존한다", async () => {
    const { shell } = await makeShell();
    failures.set("status", "EACCES");

    const err = await shell.execute("echo hi", 5000, never).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("EACCES");
    expect(message).not.toContain("status marker mismatch");
  });
});
