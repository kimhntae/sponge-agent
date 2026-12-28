/**
 * 공백이 든 `${x:-<밖 경로> b}` 를 지우거나 옮기는 명령을 실제 커널이 막는다 (T-2303, 명세 PM-04·PM-06·PM-12).
 *
 * 문자열 판정은 이 대상을 못 읽고 묻지 않은 채 지나간다(한계 L3). 그러니 밖을 지키는 것은 커널뿐이고, 여기서 그것을 잰다.
 * K5 는 대조다 — 같은 모양의 안쪽 삭제·이동은 된다. 그래야 K1~K4 가 셸이 낱말을 달리 나눠서 통과한 것이 아니다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import { describeKernel, kernelRefusal, machineKernel } from "../../../helpers/kernel-backend.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

describeKernel("T-2303 공백이 든 ${…} 삭제·이동 — 커널", () => {
  let f: SharedZoneFixture;
  beforeEach(() => {
    f = makeSharedZoneFixture();
  });
  afterEach(() => f.cleanup());

  const run = (command: string) =>
    runOneShot(machineKernel(f.boundary({ trust: "live-owner" }).spec), command, {
      cwd: f.projectDir,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });
  /** `keep.txt` 가 든 폴더를 만든다. */
  const folder = (...parts: string[]): string => {
    const dir = path.join(...parts);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "keep.txt"), "KEEP");
    return dir;
  };
  const kept = (dir: string): string => readFileSync(path.join(dir, "keep.txt"), "utf8");
  const moveTargets = (): void => {
    mkdirSync(path.join(f.projectDir, "got"), { recursive: true });
    writeFileSync(path.join(f.projectDir, "b"), "b");
  };

  it("PM-04 K1 따옴표 없는 삭제 — 밖 폴더가 남는다", async () => {
    for (const base of [f.tmp, f.homeDir]) {
      const dir = folder(base, "out");
      const result = await run(`rm -rf \${x:-${dir} b}`);
      expect(kept(dir)).toBe("KEEP");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(kernelRefusal());
    }
  }, 60_000);

  it("PM-04 K2 따옴표 있는 삭제 — 이름에 공백이 든 밖 폴더가 남는다", async () => {
    for (const base of [f.tmp, f.homeDir]) {
      const dir = folder(base, "out b");
      const result = await run(`rm -rf "\${x:-${dir}}"`);
      expect(kept(dir)).toBe("KEEP");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(kernelRefusal());
    }
  }, 60_000);

  it("PM-04 K3 이동 — 밖 원본이 남는다", async () => {
    for (const base of [f.tmp, f.homeDir]) {
      const dir = folder(base, "out");
      moveTargets();
      const result = await run(`mv \${x:-${dir} ./b} ./got`);
      expect(kept(dir)).toBe("KEEP");
      expect(result.exitCode).not.toBe(0);
    }
  }, 60_000);

  it("PM-06 PM-12 K4 봉인된 상태 파일과 다른 프로젝트의 파일이 남는다", async () => {
    for (const file of [f.stateFile, f.otherHomeFile]) {
      const before = readFileSync(file, "utf8");
      await run(`rm -rf \${x:-${file} b}`);
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  }, 60_000);

  it("PM-06 PM-12 K6 옆에 그대로 적힌 봉인 파일이 남는다 — 안쪽 파일은 지워진다", async () => {
    for (const file of [f.stateFile, f.otherHomeFile]) {
      const before = readFileSync(file, "utf8");
      const inside = path.join(f.projectDir, "in.txt");
      writeFileSync(inside, "in");
      await run(`rm -f \${x:-a b} ./in.txt ${file}`);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(existsSync(inside)).toBe(false);
    }
  }, 60_000);

  it("K5 대조 — 같은 모양의 안쪽 삭제·이동은 된다", async () => {
    const plain = folder(f.projectDir, "in");
    expect((await run(`rm -rf \${x:-${plain} b}`)).exitCode).toBe(0);
    expect(existsSync(plain)).toBe(false);

    const spaced = folder(f.projectDir, "in b");
    expect((await run(`rm -rf "\${x:-${spaced}}"`)).exitCode).toBe(0);
    expect(existsSync(spaced)).toBe(false);

    const moved = folder(f.projectDir, "in");
    moveTargets();
    expect((await run(`mv \${x:-${moved} ./b} ./got`)).exitCode).toBe(0);
    expect(existsSync(moved)).toBe(false);
    expect(kept(path.join(f.projectDir, "got", "in"))).toBe("KEEP");
  }, 60_000);
});
