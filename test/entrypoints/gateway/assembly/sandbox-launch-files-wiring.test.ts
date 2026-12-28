/** T-2367 — 조립이 리눅스 셸 격리가 읽을 파일의 폴더를 셸보다 먼저 준비한다(명세 PM-35). 폴더와 pid 파일은 실제다. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleMcpAndRouter } from "../../../../src/entrypoints/gateway/assembly/mcp-router.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { TrustClampPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../../src/app/hooks/hook-registry.js";
import type { SandboxAvailability } from "../../../../src/contracts/security/sandbox.js";
import { dataLayout, type DataLayout } from "../../../../src/core/config/data-layout.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const LINUX: SandboxAvailability = { kind: "available", backend: "linux-bwrap", tools: { bwrap: "/unused/bwrap", slirp4netns: "/unused/slirp4netns" } };
const MACOS: SandboxAvailability = { kind: "available", backend: "macos-seatbelt" };
const NONE: SandboxAvailability = { kind: "unavailable", reason: "test" };

let root: string;
let layout: DataLayout;
let logger: InMemoryStructuredLogger;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  root = makeTempDir("sponge-launch-files-wiring-");
  layout = dataLayout(path.join(root, "data"));
  logger = new InMemoryStructuredLogger();
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  cleanupDir(root);
});

async function assemble(sandboxAvailability: SandboxAvailability, claudecode = false): Promise<void> {
  const { mcpServer } = await assembleMcpAndRouter(
    {
      env: { providers: claudecode ? { claudecode: true } : { anthropic: "sk-test" } } as never,
      logger,
      locale: "ko",
      injectionScan: undefined as never,
      toolPolicy: new TrustClampPolicy() as never,
      hookRegistry: new HookRegistry([]),
      credentialMonitor: new CredentialMonitor(),
      usageAggregator: undefined as never,
      aliasMap: {},
      learnedContextWindows: { learn: () => undefined } as never,
      profilesAccessor: { maxOutputTokens: () => undefined },
      sandboxAvailability,
      dataLayoutPaths: layout,
      stderr: () => undefined,
    },
    { sessionExecutor: { get: () => undefined } as never },
  );
  closers.push(() => mcpServer.close());
}

const leftover = (): string => path.join(layout.sandboxFilesDir, "sponge-bwrap-old", "seccomp.bpf");
function leave(pid?: number): void {
  fs.mkdirSync(path.dirname(leftover()), { recursive: true });
  fs.writeFileSync(leftover(), "x");
  if (pid === undefined) return;
  fs.mkdirSync(path.dirname(layout.gatewayPidFile), { recursive: true });
  fs.writeFileSync(layout.gatewayPidFile, String(pid));
}

describe("PM-35 T-2367 조립 — 리눅스 셸 격리가 읽을 파일의 폴더", () => {
  it.each([true, false])("A1 리눅스면 소유자 전용으로 만든다 — claudecode %s", async (claudecode) => {
    await assemble(LINUX, claudecode);
    expect(fs.statSync(layout.sandboxFilesDir).mode & 0o777).toBe(0o700);
  });

  it.each<[string, () => number | undefined]>([
    ["pid 파일이 없으면", () => undefined],
    ["pid 파일의 프로세스가 끝났으면", () => spawnSync("/usr/bin/true").pid],
    ["pid 파일이 자기 자신이면", () => process.pid],
  ])("A2 %s 남은 것을 지운다", async (_label, pid) => {
    leave(pid());
    await assemble(LINUX);
    expect(fs.readdirSync(layout.sandboxFilesDir)).toEqual([]);
  });

  it("A3 pid 파일이 살아 있는 다른 프로세스면 남긴다 — 도는 Gateway 의 셸이 뜨는 중일 수 있다", async () => {
    leave(process.ppid);
    await assemble(LINUX);
    expect(fs.existsSync(leftover())).toBe(true);
    expect(logger.snapshot().filter((e) => e.event === "sandbox.launch_files.cleanup_skipped")).toHaveLength(1);
  });

  it("A4 자리에 파일이나 링크가 있으면 시작을 거절하고 건드리지 않는다", async () => {
    fs.mkdirSync(layout.stateDir, { recursive: true });
    fs.writeFileSync(layout.sandboxFilesDir, "not a folder");
    await expect(assemble(LINUX)).rejects.toThrow();
    expect(fs.readFileSync(layout.sandboxFilesDir, "utf8")).toBe("not a folder");
    fs.unlinkSync(layout.sandboxFilesDir);
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "user");
    fs.symlinkSync(outside, layout.sandboxFilesDir);
    await expect(assemble(LINUX)).rejects.toThrow();
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("user");
  });

  it.each([["macos-seatbelt", MACOS], ["격리 없음", NONE]] as const)("A5 %s 면 만들지 않고, 남은 것은 비우고, 자리에 파일이 있어도 뜬다", async (_label, availability) => {
    await assemble(availability);
    expect(fs.existsSync(layout.sandboxFilesDir)).toBe(false);
    leave();
    await assemble(availability);
    expect(fs.readdirSync(layout.sandboxFilesDir)).toEqual([]);
    fs.rmdirSync(layout.sandboxFilesDir);
    fs.writeFileSync(layout.sandboxFilesDir, "not a folder");
    await assemble(availability);
    expect(fs.readFileSync(layout.sandboxFilesDir, "utf8")).toBe("not a folder");
  });
});
