/**
 * T-176 F-1 실커널 — 예약 실행의 Claude Code 설정이 bubblewrap 에서 마운트로 걸리는가.
 *
 * Claude Code 의 Linux 샌드박스는 쓰기 거부 경로(`filesystem.denyWrite` 와 `Edit(...)` 거부 규칙 둘 다)를 읽기 전용 마운트로
 * 걸고, 없는 경로는 `/dev/null` 을 그 자리에 묶는다. 그 자리가 이미 읽기 전용인 폴더 안이면 마운트 지점을 만들지 못해 bwrap 이
 * 뜨지 않는다 — 승인 기록이 아직 없는 프로젝트의 예약 실행에서 모든 Bash 가 그렇게 깨졌다(2026-11-23 실측). 여기서는 모델 없이
 * 같은 마운트를 실제 bwrap 으로 걸어, 지금 설정은 뜨고(K-1) 중첩을 남긴 목록은 같은 이유로 실패함(K-2)을 고정한다.
 * T-1559 뒤 승인 기록은 집 밖 상태 폴더에 있다. 예약 실행은 지시 계층을 쓰지 못하므로(명세 PM-25) `skills/` 는 읽기 전용으로
 * 묶이지만, 그 안의 옛 승인 기록 자리를 따로 묶지 않아 bwrap 이 뜬다 — K-2 는 그 자리를 더한 옛 목록 모양을 대조로 남긴다.
 * 실제 `claude` 로 잰 다섯 항목은 실행 로그 `2026-11-23_cloud-linux_t176-claudecode-linux-sandbox-2.md` 가 남긴다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { claudeSandboxSettings } from "../../../../src/adapters/providers/claudecode/sandbox-claude-settings.js";
import { normalizeSandboxSpec } from "../../../../src/platform/sandbox/normalize.js";
import { isWithin } from "../../../../src/core/security/path-boundary.js";
import { describeKernel, kernelRefusal, machineSandbox } from "../../../helpers/kernel-backend.js";
import { makeSharedZoneFixture, type SharedZoneFixture } from "../../../helpers/shared-zone-fixture.js";

describeKernel(
  "T-176 F-1 예약 실행 설정의 bwrap 마운트 — 실커널",
  () => {
    let f: SharedZoneFixture;
    let skills: string;
    let record: string;

    beforeEach(() => {
      f = makeSharedZoneFixture();
      skills = path.join(f.projectDir, "skills");
      record = dataLayout(f.dataDir).projectState("daily").skillApprovalsFile;
      mkdirSync(path.join(skills, "a"), { recursive: true });
      writeFileSync(path.join(skills, "a", "SKILL.md"), "# a\n");
      mkdirSync(path.dirname(record), { recursive: true });
      writeFileSync(record, "{}\n");
    });
    afterEach(() => f.cleanup());

    /** 예약 실행 세션이 Claude Code 에 넘길 설정. */
    function cronSettings() {
      const spec = normalizeSandboxSpec(f.boundary({ trust: "deferred-owner", shellBackend: "linux-bwrap" }).spec);
      return claudeSandboxSettings(spec, true);
    }

    /** 쓰기 루트 안에 있는 쓰기 거부 경로 — `filesystem.denyWrite` 와 `Edit(//p)` 규칙에서 꺼낸다(Claude Code 는 둘 다 건다). */
    function writeDenyMounts(settings: ReturnType<typeof claudeSandboxSettings>): string[] {
      const fsys = settings.sandbox["filesystem"] as { allowWrite: string[]; denyWrite: string[] };
      const fromRules = settings.permissions.deny
        .filter((rule) => rule.startsWith("Edit(//") && !rule.endsWith("/**)"))
        .map((rule) => rule.slice("Edit(/".length, -1));
      const all = [...new Set([...fsys.denyWrite, ...fromRules])];
      return all.filter((p) => fsys.allowWrite.some((root) => isWithin(p, root)));
    }

    /** `--ro-bind / /` 위에 쓰기 루트를 열고, 쓰기 거부 경로를 얕은 것부터 읽기 전용으로 덮는다(없는 경로는 `/dev/null`). */
    function runUnder(settings: ReturnType<typeof claudeSandboxSettings>, mounts: string[], command: string) {
      const a = machineSandbox();
      if (a.kind !== "available" || a.backend !== "linux-bwrap") throw new Error("linux-bwrap only");
      const fsys = settings.sandbox["filesystem"] as { allowWrite: string[] };
      const args = ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
      for (const root of fsys.allowWrite) if (existsSync(root)) args.push("--bind", root, root);
      for (const p of [...mounts].sort((x, y) => x.split("/").length - y.split("/").length)) {
        args.push("--ro-bind", existsSync(p) ? p : "/dev/null", p);
      }
      return spawnSync(a.tools.bwrap, [...args, "--", "sh", "-c", command], { encoding: "utf8", timeout: 15_000 });
    }

    it("K-1 SA-23 지금 설정의 마운트로 bwrap 이 뜨고, 상태 폴더의 승인 기록·skills/ 쓰기는 막히고 프로젝트 쓰기는 된다", () => {
      const settings = cronSettings();
      const mounts = writeDenyMounts(settings);
      // A scheduled run may not write the instruction layer (spec PM-25), so `skills/` is a read-only mount.
      expect(mounts).toContain(skills);
      expect(mounts).not.toContain(path.join(skills, ".approved.json"));
      const recordWrite = runUnder(settings, mounts, `echo x > '${record}'`);
      expect(recordWrite.stderr).not.toMatch(/bwrap:/);
      expect(recordWrite.status).not.toBe(0);
      expect(recordWrite.stderr).toMatch(kernelRefusal());
      expect(readFileSync(record, "utf8")).toBe("{}\n");
      const skillsWrite = runUnder(settings, mounts, `mkdir '${path.join(skills, "new")}'`);
      expect(skillsWrite.stderr).not.toMatch(/bwrap:/);
      expect(skillsWrite.status).not.toBe(0);
      expect(skillsWrite.stderr).toMatch(kernelRefusal());
      expect(existsSync(path.join(skills, "new"))).toBe(false);
      const projectWrite = runUnder(settings, mounts, `echo x > '${path.join(f.projectDir, "w.txt")}'`);
      expect(projectWrite.status).toBe(0);
      expect(existsSync(path.join(f.projectDir, "w.txt"))).toBe(true);
    });

    it("K-2 대조 — 읽기 전용 skills/ 안의 없는 옛 승인 기록을 목록에 더하면 bwrap 이 마운트 지점을 만들지 못해 뜨지 않는다", () => {
      const settings = cronSettings();
      const legacy = path.join(skills, ".approved.json");
      const result = runUnder(settings, [...writeDenyMounts(settings), skills, legacy], "true");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/bwrap: Can't create file at .*\.approved\.json/);
    });
  },
  { only: "linux-bwrap" },
);
