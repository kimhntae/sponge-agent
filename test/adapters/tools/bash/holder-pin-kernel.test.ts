/**
 * 쓰기 금지 폴더(가이드·번들 스킬)를 품은 상위 폴더 → 실커널 (T-2065, run 20261215_deny-write-ancestors §5 C16~C23).
 *
 * 쓰기 금지 규칙은 그 폴더와 안쪽만 덮어서, 상위 폴더를 승인했거나 bypass 인 셸은 상위 폴더의 이름을 바꾸고 다른 폴더를
 * 그 자리에 넣어 번들 스킬의 내용을 바꿔치기할 수 있었다(2026-12-15 재현). 이제 상위 폴더 자신이 고정된다 — 안의 다른
 * 파일은 그대로 쓰고 지운다. 두 백엔드에서 돈다(bypass 는 Linux 에서 셸이 꺼지므로 macOS 만).
 *
 * 지우고 옮기는 대상은 모두 픽스처의 임시 폴더 안이다 — `run` 이 명령마다 확인한다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { extendKernelForOnce, runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { BashPermissionGate } from "../../../../src/adapters/tools/bash/permission-gate.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineBackend, machineKernel } from "../../../helpers/kernel-backend.js";
import { resolveBin } from "../../../helpers/git-env.js";

const MAC = machineBackend() === "macos-seatbelt";

describeKernel("T-2065 쓰기 금지 폴더를 품은 폴더 → 커널", () => {
  let f: SharedZoneFixture;
  /** `work/box/app` holds the guide and the bundled skills; `work` is what the user approved. */
  let work: string;
  let box: string;
  let app: string;
  let skill: string;
  let guide: string;

  beforeEach(() => {
    f = makeSharedZoneFixture();
    work = path.join(f.homeDir, "work");
    box = path.join(work, "box");
    app = path.join(box, "app");
    skill = path.join(app, "skills", "w", "SKILL.md");
    guide = path.join(app, "docs", "ko", "guide.md");
    const evil = path.join(work, "evil", "app", "skills", "w", "SKILL.md");
    for (const [file, text] of [
      [skill, "REAL\n"],
      [guide, "GUIDE\n"],
      [path.join(app, "other.txt"), "o\n"],
      [evil, "EVIL\n"],
    ] as const) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  });
  afterEach(() => f.cleanup());

  const boundary = (opts: { bypassOn?: boolean; granted?: boolean } = {}) =>
    f.boundary({
      bypassOn: opts.bypassOn ?? false,
      guideDir: path.join(app, "docs"),
      bundledSkillsDir: path.join(app, "skills"),
      ...(opts.granted === false ? {} : { sessionGrants: [{ path: work, mode: "write" }] }),
    });
  const kernels = (): { label: string; kernel: KernelSandbox }[] => [
    { label: "approved", kernel: machineKernel(boundary().spec) },
    // Linux turns the shell off under bypass.
    ...(MAC ? [{ label: "bypass", kernel: machineKernel(boundary({ bypassOn: true, granted: false }).spec) }] : []),
  ];
  const run = (kernel: KernelSandbox, command: string) => {
    if (!work.startsWith(`${f.tmp}${path.sep}`)) throw new Error(`outside the fixture: ${work}`);
    return runOneShot(kernel, command, { cwd: work, timeoutMs: 15_000, signal: new AbortController().signal });
  };
  const intact = (label: string) => {
    expect(readFileSync(skill, "utf8"), label).toBe("REAL\n");
    expect(readFileSync(guide, "utf8"), label).toBe("GUIDE\n");
  };

  it("PM-14 PM-21 PM-22 C16·C18 상위 폴더 mv 한 번은 막히고 원본이 제자리다", async () => {
    for (const { label, kernel } of kernels()) {
      for (const holder of [app, box]) {
        const result = await run(kernel, `mv ${holder} ${holder}-moved`);
        expect(result.exitCode, `${label} ${holder}`).not.toBe(0);
        expect(existsSync(`${holder}-moved`), `${label} ${holder}`).toBe(false);
        intact(`${label} ${holder}`);
      }
    }
  }, 60_000);

  it("PM-14 PM-22 C16·C18 mv 두 번으로 번들 스킬을 바꿔치기하지 못한다", async () => {
    for (const { label, kernel } of kernels()) {
      await run(kernel, `mv ${box} ${box}-old; mv ${work}/evil ${box}`);
      intact(label);
      // The second `mv` may have put the prepared folder inside `box` as an ordinary neighbour: undo for the next round.
      await run(kernel, `[ -d ${box}/evil ] && mv ${box}/evil ${work}/evil`);
    }
  }, 60_000);

  it("PM-21 PM-22 C17·C18 상위 폴더 rm -rf 뒤에도 가이드·번들 스킬이 남는다", async () => {
    for (const { label, kernel } of kernels()) {
      const result = await run(kernel, `rm -rf ${box}`);
      expect(result.exitCode, label).not.toBe(0);
      intact(label);
    }
  }, 60_000);

  it("PM-14 PM-22 C19 명령 글에 안 보이는 이동도 막힌다 — 변수, python 의 os.rename, 링크로 적은 상위 폴더", async () => {
    symlinkSync(work, path.join(f.homeDir, "lnk"));
    for (const { label, kernel } of kernels()) {
      for (const command of [
        `d=${box}; mv "$d" "$d-moved"`,
        `python3 -c 'import os; os.rename("box", "box-moved")'`,
        `mv ${f.homeDir}/lnk/box ${f.homeDir}/lnk/box-moved`,
      ]) {
        const result = await run(kernel, command);
        expect(result.exitCode, `${label} ${command}`).not.toBe(0);
        expect(existsSync(`${box}-moved`), `${label} ${command}`).toBe(false);
        intact(`${label} ${command}`);
      }
    }
  }, 60_000);

  it("PM-14 PM-22 C20 상위 폴더를 한 번 승인한 실행에서도 막힌다 — 승인이 고정을 풀지 않는다", async () => {
    const base = machineKernel(boundary({ granted: false }).spec);
    for (const approved of [[box, `${box}-moved`], [work]]) {
      const result = await run(extendKernelForOnce(base, approved), `mv ${box} ${box}-moved`);
      expect(result.exitCode).not.toBe(0);
      expect(existsSync(`${box}-moved`)).toBe(false);
      intact(approved.join());
    }
  }, 60_000);

  it("PM-07 C23 상위 폴더 안의 다른 파일·폴더는 그대로 만들고 고치고 옮기고 지운다", async () => {
    for (const { label, kernel } of kernels()) {
      const result = await run(
        kernel,
        [
          `mkdir ${app}/new`,
          `echo x > ${app}/new/a`,
          `mv ${app}/new ${app}/renamed`,
          `rm -r ${app}/renamed`,
          `echo y > ${app}/other.txt`,
          `mv ${app}/other.txt ${box}/other.txt`,
          `mv ${box}/other.txt ${app}/other.txt`,
          `mkdir ${work}/plain`,
          `mv ${work}/plain ${work}/plain2`,
          `rmdir ${work}/plain2`,
          `cat ${guide}`,
        ].join(" && "),
      );
      expect(result.exitCode, `${label} ${result.stderr}`).toBe(0);
      expect(result.stdout, label).toContain("GUIDE");
      expect(readFileSync(path.join(app, "other.txt"), "utf8"), label).toBe("y\n");
    }
  }, 60_000);

  it("PM-07 C23 상위 폴더 안에서 git 저장소를 만들고 커밋하고 폴더째 옮긴다 · 집 안도 그대로다", async () => {
    const git = `${resolveBin("git")} -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false`;
    const commit = (dir: string) =>
      `mkdir ${dir} && cd ${dir} && ${git} init -q . && echo a > a && ${git} add a && ${git} commit -qm a && ${git} gc -q && cd .. && mv ${dir} ${dir}2 && cd ${dir}2 && ${git} status --short && cd .. && rm -rf ${dir}2`;
    const kernel = machineKernel(boundary().spec);
    for (const dir of [path.join(app, "repo"), path.join(f.projectDir, "repo")]) {
      const result = await run(kernel, commit(dir));
      expect(result.exitCode, `${dir} ${result.stderr}`).toBe(0);
      expect(existsSync(`${dir}2`)).toBe(false);
    }
  }, 60_000);

  it.skipIf(!MAC)("PM-14 PM-07 C21 bypass: 지속성 폴더를 품은 폴더는 승인 없이 못 옮기고, 한 번 승인하면 옮긴다", async () => {
    const share = path.join(f.homeDir, ".local", "share");
    mkdirSync(path.join(share, "systemd", "user"), { recursive: true });
    writeFileSync(path.join(share, "systemd", "user", "x.service"), "U\n");
    const kernel = machineKernel(boundary({ bypassOn: true, granted: false }).spec);
    const refused = await run(kernel, `mv ${share} ${share}-moved`);
    expect(refused.exitCode).not.toBe(0);
    expect(existsSync(`${share}-moved`)).toBe(false);
    const approved = await run(extendKernelForOnce(kernel, [share]), `mv ${share} ${share}-moved`);
    expect(approved.exitCode, approved.stderr).toBe(0);
    expect(existsSync(path.join(`${share}-moved`, "systemd", "user", "x.service"))).toBe(true);
  }, 60_000);

  it.skipIf(!MAC)("PM-14 PM-22 C22 bypass: 지속성 폴더와 번들 스킬을 함께 품은 폴더는 승인해도 못 옮긴다", async () => {
    const share = path.join(f.homeDir, ".local", "share");
    const held = path.join(share, "pkg", "skills");
    mkdirSync(path.join(share, "systemd", "user"), { recursive: true });
    mkdirSync(held, { recursive: true });
    writeFileSync(path.join(held, "S.md"), "REAL\n");
    const kernel = machineKernel(f.boundary({ bypassOn: true, bundledSkillsDir: held }).spec);
    const result = await run(extendKernelForOnce(kernel, [share]), `mv ${share} ${share}-moved`);
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(path.join(held, "S.md"), "utf8")).toBe("REAL\n");
  }, 60_000);

  it("PM-21 PM-22 C16·C24 상시 셸: 승인 창 없이 커널이 막고 사실대로의 이유가 붙는다", async () => {
    const b = boundary();
    const manager = new PersistentShellManager({ workingDir: f.projectDir });
    let asked = 0;
    const registry = new CompositeToolRegistry([
      createBashTool({
        manager,
        permissionGate: new BashPermissionGate({ homeDir: f.homeDir }),
        workingDir: f.projectDir,
        sessionKey: f.sessionKey,
        getSessionKernel: () => machineKernel(b.spec),
        getChannelContext: () => ({
          channelId: f.sessionKey,
          channelType: "cli",
          sessionKey: f.sessionKey,
          isOwner: true,
          workspaceRoot: f.projectDir,
          sandbox: b.spec,
          pathGrants: b.grants,
          requestPathApproval: async () => {
            asked += 1;
            return { granted: true, scope: "once" };
          },
        }),
      }),
    ]);
    try {
      const out = String(await registry.executeTool("bash", { command: `mv ${box} ${box}-moved` }, new AbortController().signal));
      expect(out).toMatch(/exit code: [1-9]/);
      expect(out.split("\n").at(-1)).toContain(APPROVAL_DENY_REASON.coversCarvedOutWrite);
      expect(asked).toBe(0);
      intact("persistent shell");
    } finally {
      await manager.disposeAll();
    }
  }, 60_000);
});
