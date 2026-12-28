import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveBin } from "../../helpers/git-env.js";
import { makeTempDirAsync, cleanupDirAsync } from "../../helpers/temp-dir.js";
import { checkHookFiles } from "../../../src/platform/security/hook-audit.js";
import { securityAuditText } from "../../../src/core/security/security-audit-text.js";
import { auditExitCode } from "../../../src/core/security/audit-exit-code.js";

describe("checkHookFiles", () => {
  let tmpDir: string;
  let hooksDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-hook-audit-");
    hooksDir = path.join(tmpDir, "hooks");
  });

  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  it("hooks 디렉토리 없음 → 빈 배열 (ENOENT graceful)", async () => {
    const findings = await checkHookFiles(hooksDir, "en");
    expect(findings).toEqual([]);
  });

  /** The one finding a hooks folder that cannot be listed produces. */
  const dirUnreadable = (code: string) => [
    {
      checkId: "hook.unreadable",
      severity: "warning",
      message: expect.stringMatching(new RegExp(`${code}.*${hooksDir}`)),
      path: hooksDir,
    },
  ];

  it("T-1700 H1 hooks 경로가 폴더가 아니라 파일이면(없음이 아닌 오류) reject 하지 않고 hook.unreadable 경고다", async () => {
    await fs.writeFile(hooksDir, "not a directory", "utf-8");
    expect(await checkHookFiles(hooksDir, "en")).toEqual(dirUnreadable("ENOTDIR"));
  });

  it.skipIf(process.getuid?.() === 0)("T-1700 H2 목록을 읽을 수 없는 hooks 폴더는 hook.unreadable 경고다", async () => {
    await fs.mkdir(hooksDir);
    await fs.chmod(hooksDir, 0o000);
    try {
      expect(await checkHookFiles(hooksDir, "en")).toEqual(dirUnreadable("EACCES"));
    } finally {
      await fs.chmod(hooksDir, 0o700);
    }
  });

  it("T-2329 X4 hooks 폴더를 읽지 못하면 종료 코드는 2 다", async () => {
    await fs.writeFile(hooksDir, "not a directory", "utf-8");
    expect(auditExitCode(await checkHookFiles(hooksDir, "en"))).toBe(2);
  });

  it("T-1700 H3 폴더를 못 읽은 발견은 두 언어에서 문장만 다르고, 파일용 문장이 아니다", async () => {
    await fs.writeFile(hooksDir, "not a directory", "utf-8");
    const [ko] = await checkHookFiles(hooksDir, "ko");
    const [en] = await checkHookFiles(hooksDir, "en");
    expect({ ...ko, message: "" }).toEqual({ ...en, message: "" });
    expect(ko!.message).toMatch(/[가-힣]/);
    expect(en!.message).not.toMatch(/[가-힣]/);
    expect(ko!.message).not.toBe(securityAuditText("ko").hookUnreadable("ENOTDIR", hooksDir));
    expect(en!.message).not.toBe(securityAuditText("en").hookUnreadable("ENOTDIR", hooksDir));
  });

  it("hooks dir 있고 파일 없음 → 빈 배열", async () => {
    await fs.mkdir(hooksDir);
    const findings = await checkHookFiles(hooksDir, "en");
    expect(findings).toEqual([]);
  });

  it("world-writable hook 파일 → critical finding", async () => {
    await fs.mkdir(hooksDir);
    const hookFile = path.join(hooksDir, "on-run.js");
    await fs.writeFile(hookFile, "export default () => {}");
    await fs.chmod(hookFile, 0o777); // umask 우회: 명시적 chmod
    const findings = await checkHookFiles(hooksDir, "en");
    expect(findings.some(f => f.checkId === "hook.world-writable" && f.severity === "critical")).toBe(true);
  });

  it("실행 불가 hook 파일 → info finding", async () => {
    await fs.mkdir(hooksDir);
    const hookFile = path.join(hooksDir, "on-run.js");
    await fs.writeFile(hookFile, "export default () => {}", { mode: 0o644 });
    const findings = await checkHookFiles(hooksDir, "en");
    expect(findings.some(f => f.checkId === "hook.not-executable" && f.severity === "info")).toBe(true);
  });

  it("실행 가능한 정상 파일(755) → finding 없음", async () => {
    await fs.mkdir(hooksDir);
    const hookFile = path.join(hooksDir, "on-run.js");
    await fs.writeFile(hookFile, "export default () => {}", { mode: 0o755 });
    const findings = await checkHookFiles(hooksDir, "en");
    expect(findings).toEqual([]);
  });
});

describe("T-1644 checkHookFiles — 설정 언어는 문장만 바꾼다", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-hook-audit-locale-");
  });

  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  it("T-1644 C3·C4 world-writable·실행 불가·정상 파일 — 두 언어의 판정이 같고 mode·경로·명령이 남는다", async () => {
    for (const [name, mode] of [["a.js", 0o777], ["b.js", 0o644], ["c.js", 0o755]] as const) {
      await fs.writeFile(path.join(tmpDir, name), "export default () => {}");
      await fs.chmod(path.join(tmpDir, name), mode);
    }
    const ko = await checkHookFiles(tmpDir, "ko");
    const en = await checkHookFiles(tmpDir, "en");
    const shape = (findings: typeof ko) =>
      findings.map(({ message: _message, remediation, ...rest }) => ({ ...rest, hasFix: remediation !== undefined }));
    expect(shape(ko)).toEqual(shape(en));
    expect(ko.map((f) => f.checkId)).toEqual(["hook.world-writable", "hook.not-executable"]);
    for (const [i, command] of ["chmod go-w", "chmod +x"].entries()) {
      expect(ko[i]!.message).toMatch(/[가-힣]/);
      for (const finding of [ko[i]!, en[i]!]) {
        expect(finding.message).toContain(finding.path!);
        expect(finding.remediation).toContain(`${command} ${finding.path}`);
      }
    }
    expect(ko[0]!.message).toContain("777");
    expect(en[0]!.message).toContain("777");
  });
});

// T-2337 — group counts as "someone else", as it does for the config file.
describe("T-2337 checkHookFiles — 그룹 쓰기도 심각이다", () => {
  let tmpDir: string;
  let hook: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-hook-audit-group-");
    hook = path.join(tmpDir, "a.js");
    await fs.writeFile(hook, "");
  });
  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  it.each([0o720, 0o702, 0o775])("SA-07 %o — 심각이고, 안내한 명령을 실행하면 사라진다", async (mode) => {
    await fs.chmod(hook, mode);
    for (const [locale, group] of [["ko", "그룹"], ["en", "group"]] as const) {
      const findings = await checkHookFiles(tmpDir, locale);
      expect(findings.map((f) => [f.checkId, f.severity])).toEqual([["hook.world-writable", "critical"]]);
      expect(findings[0]!.message).toContain(group);
      expect(findings[0]!.remediation).toContain(`chmod go-w ${hook}`);
    }
    expect(auditExitCode(await checkHookFiles(tmpDir, "en"))).toBe(1);
    execFileSync(resolveBin("chmod"), ["go-w", hook]);
    expect(await checkHookFiles(tmpDir, "en")).toEqual([]);
  });

  it.each([0o755, 0o750, 0o700])("SA-07 %o — 남이 쓸 수 없으면 발견이 없다", async (mode) => {
    await fs.chmod(hook, mode);
    expect(await checkHookFiles(tmpDir, "en")).toEqual([]);
  });
});

describe("T-1679 checkHookFiles — 없음은 ENOENT 만, 그 밖은 못 읽음", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-hook-audit-unreadable-");
  });

  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  /** A link to itself: listed by `readdir`, but `stat` fails with ELOOP, root included. */
  async function selfLink(name: string): Promise<string> {
    const link = path.join(tmpDir, name);
    await fs.symlink(link, link);
    return link;
  }

  it("T-1679 H1 stat 하지 못하는 항목은 hook.unreadable 경고다", async () => {
    const link = await selfLink("loop.js");
    const findings = await checkHookFiles(tmpDir, "en");
    expect(findings).toEqual([
      { checkId: "hook.unreadable", severity: "warning", message: expect.stringContaining("ELOOP"), path: link },
    ]);
  });

  it("T-2329 X4 hook 파일 하나를 stat 하지 못해도 종료 코드는 2 다", async () => {
    await selfLink("loop.js");
    expect(auditExitCode(await checkHookFiles(tmpDir, "en"))).toBe(2);
  });

  it("T-1679 H2 못 읽는 항목이 있어도 나머지 hook 을 계속 검사한다", async () => {
    await selfLink("a-loop.js");
    for (const [name, mode] of [["b.js", 0o777], ["c.js", 0o755]] as const) {
      await fs.writeFile(path.join(tmpDir, name), "export default () => {}");
      await fs.chmod(path.join(tmpDir, name), mode);
    }
    const findings = await checkHookFiles(tmpDir, "en");
    expect(findings.map((f) => [f.checkId, path.basename(f.path!)]).sort()).toEqual([
      ["hook.unreadable", "a-loop.js"],
      ["hook.world-writable", "b.js"],
    ]);
  });

  it("T-1679 H3 끊어진 링크(ENOENT)는 건너뛴다", async () => {
    await fs.symlink(path.join(tmpDir, "gone"), path.join(tmpDir, "dangling.js"));
    expect(await checkHookFiles(tmpDir, "en")).toEqual([]);
  });
});

// T-1644 C12 (compile-only, never called): `pnpm typecheck` fails if a call without a locale starts to compile.
export const hookAuditWithoutLocale = () =>
  // @ts-expect-error the locale argument is required
  checkHookFiles("hooks");
