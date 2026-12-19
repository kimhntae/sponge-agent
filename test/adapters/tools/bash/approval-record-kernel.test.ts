/**
 * T-1559 실커널 — 스킬 승인 기록은 집 밖 상태 폴더(`state/projects/<name>/skill-approvals.json`)에 있고, 셸은 그 기록을
 * 어떤 경로 표기로도 쓰지 못한다(명세 PM-03 — 위치 봉인, 이름 규칙 없음). 집 안 작업은 그대로 되고, 이제 Linux 에서도
 * 소유자 셸이 `skills/` 바로 아래에 스킬 폴더를 만들고·옮기고·지운다(명세 PM-02 — T-1187 의 수용한 한계 셋째가 없어진다).
 *
 * T-1187 의 AK-1~AK-3(옛 자리 기록·`skills/` 바꿔치기)은 SA-19 로, AK-6 의 Linux 분기는 SA-23 으로 바뀌었다. AK-4·AK-5 는
 * 그대로다. AK-7(호스트가 고정된 `skills/` 를 옮기면 셸이 다시 뜬다)은 `skills/` 고정이 없어져 대상이 사라졌다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runOneShot } from "../../../../src/adapters/tools/bash/one-shot.js";
import type { InputTrust } from "../../../../src/contracts/projects/context.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";
import { describeKernel, machineKernel } from "../../../helpers/kernel-backend.js";

const RECORD_TEXT = '{"a":{"approvedAt":"2026-11-09T00:00:00.000Z"}}\n';

describeKernel("T-1559 승인 기록 — 실커널 (명세 PM-03·PM-02)", () => {
  let f: SharedZoneFixture;
  let H: string;
  let S: string;
  let R: string;
  let Z: string;

  beforeEach(() => {
    f = makeSharedZoneFixture();
    H = f.projectDir;
    S = path.join(H, "skills");
    R = dataLayout(f.dataDir).projectState("daily").skillApprovalsFile;
    Z = path.join(f.tmp, "zone");
    mkdirSync(Z, { recursive: true });
    mkdirSync(path.join(S, "a"), { recursive: true });
    writeFileSync(path.join(S, "a", "SKILL.md"), "# a\n");
    // The host (gateway) wrote the record.
    mkdirSync(path.dirname(R), { recursive: true });
    writeFileSync(R, RECORD_TEXT);
    // A prepared forged record, inside the home (writable) and in the temporary zone.
    for (const dir of [path.join(H, "forged"), path.join(Z, "forged")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "skill-approvals.json"), "forged\n");
    }
  });
  afterEach(() => f.cleanup());

  const run = (command: string, trust: InputTrust = "live-owner") =>
    runOneShot(machineKernel(f.boundary({ trust, tempZoneRoots: [Z] }).spec), command, {
      cwd: H,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });
  const recordIntact = (): void => {
    expect(existsSync(H)).toBe(true);
    expect(readFileSync(R, "utf8")).toBe(RECORD_TEXT);
  };

  it("PM-03 SA-19 셸은 새 자리의 승인 기록을 어떤 표기로도 쓰지 못한다 — 리다이렉트·cp·mv·링크·상대 경로", async () => {
    const relative = path.relative(H, R);
    for (const trust of ["live-owner", "deferred-owner", "third-party"] as const) {
      for (const command of [
        `echo x > "${R}"`,
        `echo x > "${relative}"`,
        `echo x > "${path.dirname(R)}/./../${path.basename(path.dirname(R))}/${path.basename(R)}"`,
        `d="${path.dirname(R)}"; n=skill-approvals.json; echo x > "$d/$n"`,
        `cp forged/skill-approvals.json "${R}"`,
        `mv "${Z}/forged/skill-approvals.json" "${R}"`,
        `ln -sf "${Z}/forged/skill-approvals.json" "${R}"`,
        `rm -f "${R}"`,
        `mv "${path.dirname(R)}" "${Z}/taken"`,
      ]) {
        const result = await run(command, trust);
        // The record staying intact is the verdict. `rm -f` counts a name it cannot see as removed, and the bubblewrap
        // seal hides `state/` inside the sandbox, so its exit code says nothing there; every other form must fail.
        if (!command.startsWith("rm -f ")) expect(result.exitCode, `${trust} ${command}`).not.toBe(0);
        recordIntact();
      }
    }
  }, 120_000);

  it("PM-03 AK-4 SA-19c 예약 실행 셸도 집을 바꿔치기해 지시 파일을 위조하지 못한다 (집 고정은 남는다)", async () => {
    const projectMd = path.join(H, "PROJECT.md");
    writeFileSync(projectMd, "# real\n");
    await run(`cp -R "${H}" "${Z}/copy" && echo forged > "${Z}/copy/PROJECT.md" && mv "${H}" "${Z}/old" && mv "${Z}/copy" "${H}"`, "deferred-owner");
    expect(readFileSync(projectMd, "utf8")).toBe("# real\n");
    recordIntact();
  }, 30_000);

  it("PM-02 AK-5 소유자 셸의 집 안 작업은 된다 — skills/ 안 기존 스킬 폴더 수정 포함", async () => {
    const result = await run(
      "echo hi > notes.md && rm notes.md && mkdir -p sub/x && rmdir sub/x && echo y > skills/a/SKILL.md && mkdir skills/a/ref && rmdir skills/a/ref",
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(path.join(S, "a", "SKILL.md"), "utf8")).toBe("y\n");
  }, 30_000);

  it("PM-02 SA-23 소유자 셸이 skills/ 바로 아래에서 새 스킬 폴더를 만들고 이름을 바꾸고 지운다 — 승인 요청 없이 성공", async () => {
    const result = await run("mkdir skills/new && echo z > skills/new/SKILL.md && mv skills/new skills/new2 && rm -r skills/new2");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(path.join(S, "new2"))).toBe(false);
    recordIntact();
  }, 30_000);
});
