import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { listFileNames } from "../../../../src/platform/fs/list-dirs.js";
import { allowAllGate } from "../../../helpers/allow-all-gate.js";
import { fakeKernel, passThroughSpawner } from "../../../helpers/fake-kernel.js";

/**
 * 셸은 프로젝트 폴더 바로 아래의 파일 생성을 막지 않는다 — 임시 파일을 만드는 명령이 많다. 대신 명령이
 * 끝난 뒤 새로 생긴 파일을 결과 끝에 알린다(명세 WM-03의 알려진 한계).
 */
describe("WM-03 셸이 프로젝트 폴더 바로 아래에 만든 파일을 결과에 알린다", () => {
  let home: string;
  let manager: PersistentShellManager;
  let registry: CompositeToolRegistry;
  const signal = new AbortController().signal;
  const run = async (command: string): Promise<string> => String(await registry.executeTool("bash", { command }, signal));

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "sponge-stray-")));
    writeFileSync(join(home, "PROJECT.md"), "# p\n");
    writeFileSync(join(home, "old-stray.md"), "x");
    manager = new PersistentShellManager({ spawnSandboxed: passThroughSpawner(), workingDir: home });
    registry = new CompositeToolRegistry([createBashTool({
      manager,
      workingDir: home,
      permissionGate: allowAllGate(),
      getSessionKernel: () => fakeKernel({ writePaths: [home] }),
      listTopLevelFiles: () => listFileNames(home),
    })]);
  });
  afterEach(async () => {
    await manager.disposeAll();
    rmSync(home, { recursive: true, force: true });
  });

  it("T-K3-11 T-K3-12 WM-03 파일은 만들어지고, 원래 출력 뒤에 알림 한 줄이 붙는다", async () => {
    const output = await run("echo hello; echo x > stray.md");
    expect(readdirSync(home)).toContain("stray.md");
    expect(output).toContain("hello");
    expect(output.indexOf("hello")).toBeLessThan(output.indexOf("[Notice:"));
    expect(output).toContain("stray.md");
  });

  it("T-K3-13 T-K3-14 바로 아래에 새로 생긴 것이 없으면 출력이 그대로다", async () => {
    for (const command of ["ls", "mkdir -p 주식 && echo x > 주식/a.md", "echo y >> PROJECT.md", "echo z > .tmpfile"]) {
      expect(await run(command), command).not.toContain("[Notice:");
    }
  });

  it("T-K3-15 실패한 명령이 남긴 파일도 알리고, 오류 출력은 가려지지 않는다", async () => {
    const output = await run("echo x > half.md; ls no-such-dir");
    expect(output).toContain("No such file");
    expect(output).toContain("half.md");
  });

  it("T-K3-16 목록 함수가 없는 조립에서는 아무것도 붙이지 않는다", async () => {
    const plain = new CompositeToolRegistry([createBashTool({
      manager,
      workingDir: home,
      sessionKey: "other",
      permissionGate: allowAllGate(),
      getSessionKernel: () => fakeKernel({ writePaths: [home] }),
    })]);
    const output = String(await plain.executeTool("bash", { command: "echo x > another.md" }, signal));
    expect(output).not.toContain("[Notice:");
  });
});
