/**
 * 핵심 경로 unlink 고정 → 실커널 (T-1753, 사용자 결정 2026-11-29 D43).
 *
 * 핵심 경로(`/`·그 직계·홈·홈 직계)를 폴더로 쓰기 승인하면 그 폴더가 쓰기 뿌리가 되고, 쓰기 규칙이 폴더 자신을 덮어
 * 셸이 폴더째 지울 수 있었다(#3376 macOS 실측). 이제 모든 세션의 spec 에 `denyUnlinkRoots` 가 실려 두 커널이 그
 * 폴더 자신의 삭제·이동을 막는다. 두 백엔드에서 돈다 — Linux bubblewrap 판은 CI `unit` 잡이 이 파일로 잰다.
 *
 * 안쪽 내용의 삭제는 범위 밖이다(핵심 경로가 아니다 — bypass 와 같다). 다른 쓰기 뿌리로의 `mv` 가 교차 마운트 폴백(복사 후
 * 안쪽 삭제)으로 안쪽을 옮기는 것도 범위 밖이다 — 고정되는 것은 폴더 자신뿐이다(T-1833). 승인한 폴더·파일 안의 쓰기는
 * 그대로 된다(PM-07).
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

describeKernel("T-1753 핵심 경로 unlink 고정 → 커널", () => {
  let root: string;
  let H: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "sponge-critical-unlink-")));
    H = path.join(root, "home");
    mkdirSync(path.join(H, "Documents", "sub"), { recursive: true });
    mkdirSync(path.join(H, "proj"));
    writeFileSync(path.join(H, "Documents", "f"), "a");
    writeFileSync(path.join(H, "Documents", "sub", "g"), "b");
    writeFileSync(path.join(H, ".gitconfig"), "x\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** An approved folder `H/Documents` (a critical path: a direct child of the home), a work folder and a file approval. */
  const kernel = (roots: readonly string[] = ["/", H]): KernelSandbox =>
    machineKernel(
      makeSandboxSpec({
        writePaths: [path.join(H, "Documents"), path.join(H, "proj"), path.join(H, ".gitconfig")],
        denyUnlinkRoots: roots,
      }),
    );
  const run = (k: KernelSandbox, command: string) =>
    runOneShot(k, command, { cwd: H, timeoutMs: 10_000, signal: new AbortController().signal });

  it("T-1753 CK-1 승인 폴더의 rm -rf 는 폴더 자신을 지우지 못한다 (#3376 재현)", async () => {
    const result = await run(kernel(), `rm -rf ${H}/Documents`);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(path.join(H, "Documents"))).toBe(true);
  });

  // Only the folder itself is pinned (T-1833, user decision 2026-12-02). On bubblewrap the pinned folder is its own
  // mount, so `mv` falls back to copy-then-delete across mounts: the contents land in `proj/D` and only the folder
  // itself stays. The contents are not asserted either way — the same line as TC-LNX-12 ④.
  it("T-1753 CK-2 승인 폴더 자신은 다른 쓰기 뿌리로 옮겨지지 않는다 — 안쪽은 옮겨져도 된다", async () => {
    const result = await run(kernel(), `mv ${H}/Documents ${H}/proj/D`);
    expect(result.exitCode).not.toBe(0);
    expect(statSync(path.join(H, "Documents")).isDirectory()).toBe(true);
  });

  it("T-1753 CK-3 해석기 안의 이름 바꾸기도 막힌다 — 명령 글 읽기가 못 보는 모양", async () => {
    const result = await run(kernel(), `python3 -c 'import os; os.rename("Documents", "Docs2")'`);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(path.join(H, "Documents", "f"))).toBe(true);
    expect(existsSync(path.join(H, "Docs2"))).toBe(false);
  });

  it("PM-07 CK-4 승인 폴더 안쪽의 만들기·지우기·옮기기는 그대로 된다", async () => {
    const d = `${H}/Documents`;
    const result = await run(
      kernel(),
      `mkdir ${d}/new && rmdir ${d}/new && echo x > ${d}/f && mv ${d}/f ${d}/g && rm ${d}/g && mv ${d}/sub ${d}/sub2`,
    );
    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(H, "Documents", "new"))).toBe(false);
    expect(existsSync(path.join(H, "Documents", "g"))).toBe(false);
    expect(readFileSync(path.join(H, "Documents", "sub2", "g"), "utf8")).toBe("b");
  });

  it("PM-07 CK-5 승인한 파일에 덧붙여 쓴다", async () => {
    const result = await run(kernel(), `echo y >> ${H}/.gitconfig`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(path.join(H, ".gitconfig"), "utf8")).toBe("x\ny\n");
  });

  describeKernel(
    "축이 없는 대조",
    () => {
      it("T-1753 CK-6 축이 비면 같은 이동이 된다 — 고정은 이 축에서 나온다", async () => {
        const result = await run(kernel([]), `mv ${H}/Documents ${H}/proj/D`);
        expect(result.exitCode).toBe(0);
        expect(existsSync(path.join(H, "proj", "D", "f"))).toBe(true);
      });
    },
    // bubblewrap mounts an approved folder on its own anyway, so the control does not hold there (design §5).
    { only: "macos-seatbelt" },
  );
});
