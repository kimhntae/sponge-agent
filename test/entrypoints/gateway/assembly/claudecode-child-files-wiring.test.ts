/** T-2366 — 조립이 claude 가 읽을 파일의 폴더를 준비해 router 에 넘긴다. router 공장만 가짜, 폴더와 pid 파일은 실제다. */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock("../../../../src/app/bootstrap/provider-router.js", () => ({
  createProviderRouter: (_credentials: unknown, deps: Record<string, unknown>) => {
    captured.push(deps);
    return { providerCount: 1, execute: async () => ({ assistantText: "" }) };
  },
}));

import { assembleMcpAndRouter } from "../../../../src/entrypoints/gateway/assembly/mcp-router.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { TrustClampPolicy } from "../../../../src/app/security/tool-capability-tables.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../../src/app/hooks/hook-registry.js";
import { dataLayout, type DataLayout } from "../../../../src/core/config/data-layout.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

let root: string;
let layout: DataLayout;
let logger: InMemoryStructuredLogger;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  root = makeTempDir("sponge-child-files-wiring-");
  layout = dataLayout(path.join(root, "data"));
  logger = new InMemoryStructuredLogger();
});
afterEach(async () => {
  captured.length = 0;
  for (const close of closers.splice(0)) await close();
  cleanupDir(root);
});

async function assemble(claudecode = true): Promise<void> {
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
      sandboxAvailability: { kind: "unavailable", reason: "test" },
      dataLayoutPaths: layout,
      stderr: () => undefined,
    },
    { sessionExecutor: { get: () => undefined } as never },
  );
  closers.push(() => mcpServer.close());
}

const leftover = (): string => path.join(layout.cliFilesDir, "sponge-mcp-old.json");
function leave(pid?: number): void {
  fs.mkdirSync(layout.cliFilesDir, { recursive: true });
  fs.writeFileSync(leftover(), "{}");
  if (pid === undefined) return;
  fs.mkdirSync(path.dirname(layout.gatewayPidFile), { recursive: true });
  fs.writeFileSync(layout.gatewayPidFile, String(pid));
}

describe("PM-35 T-2366 조립 — claude 가 읽을 파일의 폴더", () => {
  it("A1 소유자 전용으로 만들어 그 경로를 넘긴다", async () => {
    await assemble();
    expect(fs.statSync(layout.cliFilesDir).mode & 0o777).toBe(0o700);
    expect(captured[0]!["claudeCodeFilesDir"]).toBe(layout.cliFilesDir);
  });

  it.each<[string, () => number | undefined]>([
    ["A2 pid 파일이 없으면", () => undefined],
    ["A4 pid 파일의 프로세스가 끝났으면", () => spawnSync("/usr/bin/true").pid],
    ["A5 pid 파일이 자기 자신이면", () => process.pid],
  ])("%s 남은 파일을 지운다", async (_label, pid) => {
    leave(pid());
    await assemble();
    expect(fs.readdirSync(layout.cliFilesDir)).toEqual([]);
  });

  it("A3 pid 파일이 살아 있는 다른 프로세스면 남긴다 — 도는 Gateway 의 파일일 수 있다", async () => {
    leave(process.ppid);
    await assemble();
    expect(fs.existsSync(leftover())).toBe(true);
    expect(logger.snapshot().filter((e) => e.event === "claudecode.child_files.cleanup_skipped")).toHaveLength(1);
  });

  it("A6 claudecode 가 꺼져 있으면 만들지 않고, 그 자리에 파일이 있어도 뜬다", async () => {
    await assemble(false);
    expect(fs.existsSync(layout.cliFilesDir)).toBe(false);
    fs.mkdirSync(layout.stateDir, { recursive: true });
    fs.writeFileSync(layout.cliFilesDir, "not a folder");
    await assemble(false);
    expect(fs.readFileSync(layout.cliFilesDir, "utf8")).toBe("not a folder");
  });

  it("A7 claudecode 가 꺼져 있어도 남은 파일은 지운다", async () => {
    leave();
    await assemble(false);
    expect(fs.readdirSync(layout.cliFilesDir)).toEqual([]);
  });

  it("A8 켜져 있는데 폴더 자리에 파일이나 링크가 있으면 시작을 거절한다", async () => {
    fs.mkdirSync(layout.stateDir, { recursive: true });
    fs.writeFileSync(layout.cliFilesDir, "not a folder");
    await expect(assemble()).rejects.toThrow();
    fs.unlinkSync(layout.cliFilesDir);
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep"), "user");
    fs.symlinkSync(outside, layout.cliFilesDir);
    await expect(assemble()).rejects.toThrow();
    expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("user");
  });
});
