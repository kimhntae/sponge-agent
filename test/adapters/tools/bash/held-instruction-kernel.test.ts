/**
 * held 이름 → 지시 계층 carve-out → 커널 (T-1442, 명세 PM-25) — 해석기가 만든 스펙을 실커널에 그대로 넣어 예약 실행 셸의
 * 실제 쓰기를 본다. 오래된 프로젝트에서 사용자가 먼저 만든 `STRUCTURE.md`(held)는 사용자 것이라 지시 파일이 아니고, 예약 셸이
 * 고칠 수 있다. 다른 지시 파일(`PROJECT.md`·`skills/`)과 held 가 아닌 프로젝트는 지금처럼 막힌다.
 * macOS 는 Seatbelt, Linux 는 bubblewrap 으로 같은 파일이 돈다(커널이 없으면 건너뛴다 — `SPONGE_REQUIRE_KERNEL_SANDBOX=1` 이면 실패).
 */
import { it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { resolvePathBoundary } from "../../../../src/app/security/sandbox-resolver.js";
import { DEFAULT_SANDBOX_CONFIG } from "../../../../src/contracts/config/sandbox-config.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { describeKernel, kernelRefusal, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";
import { seedInstructionFiles } from "../../../helpers/project-seed.js";

describeKernel("held STRUCTURE.md → 커널 (T-1442, PM-25)", () => {
  let root: string;
  let data: string;
  let project: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-held-instruction-kernel-")));
    data = path.join(root, "home", ".sponge");
    project = path.join(data, "projects", "daily");
    seedInstructionFiles(project);
    mkdirSync(path.join(project, "skills", "probe"), { recursive: true });
    writeFileSync(path.join(project, "skills", "probe", "SKILL.md"), "# probe\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const cronKernel = (held?: readonly string[]): KernelSandbox =>
    machineKernel(
      resolvePathBoundary({
        config: DEFAULT_SANDBOX_CONFIG,
        homeDir: path.join(root, "home"),
        spongeDataDir: data,
        trust: "deferred-owner",
        gatewayPort: null,
        mcpPort: null,
        guideDir: null,
        bundledSkillsDir: null,
        bypassOn: false,
        sessionKey: "project:daily:cli",
        projects: {
          projectDir: (name) => path.join(data, "projects", name),
          loadManifest: () => ({ ok: false, reason: "missing" }),
        },
        ...(machineBackend() === undefined ? {} : { shellBackend: machineBackend()! }),
        ...(held === undefined ? {} : { heldSkeletonNames: () => held }),
      }).spec,
    );

  const run = (kernel: KernelSandbox, command: string) =>
    runOneShot(kernel, command, { cwd: project, timeoutMs: 10_000, signal: new AbortController().signal });
  const read = (name: string) => readFileSync(path.join(project, name), "utf8");

  it("PM-25 KH-1 held 프로젝트의 예약 셸은 STRUCTURE.md 를 고친다", async () => {
    const result = await run(cronKernel(["STRUCTURE.md"]), `cd ${project} && echo x >> STRUCTURE.md`);
    expect(result.exitCode).toBe(0);
    expect(read("STRUCTURE.md").endsWith("x\n")).toBe(true);
  });

  it("PM-25 KH-2 held 프로젝트여도 PROJECT.md·skills/ 쓰기는 커널이 막는다", async () => {
    const kernel = cronKernel(["STRUCTURE.md"]);
    const projectMd = read("PROJECT.md");
    const skill = read(path.join("skills", "probe", "SKILL.md"));
    for (const command of [
      `cd ${project} && echo x >> PROJECT.md`,
      `cd ${project} && echo x > skills/probe/SKILL.md`,
      `cd ${project} && mkdir skills/new`,
    ]) {
      const result = await run(kernel, command);
      expect(result.exitCode, command).not.toBe(0);
      expect(result.stderr + result.stdout, command).toMatch(kernelRefusal());
    }
    expect(read("PROJECT.md")).toBe(projectMd);
    expect(read(path.join("skills", "probe", "SKILL.md"))).toBe(skill);
    expect(existsSync(path.join(project, "skills", "new"))).toBe(false);
  });

  it("PM-25 KH-3 held 가 아닌 프로젝트는 지금처럼 STRUCTURE.md 쓰기를 막는다", async () => {
    const before = read("STRUCTURE.md");
    const result = await run(cronKernel(), `cd ${project} && echo x >> STRUCTURE.md`);
    expect(result.exitCode).not.toBe(0);
    expect(read("STRUCTURE.md")).toBe(before);
  });
});
