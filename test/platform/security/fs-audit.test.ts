import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { makeTempDirAsync, cleanupDirAsync } from "../../helpers/temp-dir.js";
import { checkDataDirPermissions, checkFsPermissions } from "../../../src/platform/security/fs-audit.js";
import { securityAuditText } from "../../../src/core/security/security-audit-text.js";
import { auditExitCode } from "../../../src/core/security/audit-exit-code.js";

describe("checkFsPermissions", () => {
  let tmpDir: string;
  let stateDir: string;
  let configPath: string;
  let sessionsDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-fs-audit-");
    stateDir = path.join(tmpDir, "state");
    configPath = path.join(tmpDir, "config.json");
    sessionsDir = path.join(tmpDir, "sessions");
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.writeFile(configPath, "{}", { mode: 0o600 });
    await fs.mkdir(sessionsDir, { mode: 0o700 });
  });

  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  it("권한이 올바른 경우 → finding 없음", async () => {
    const findings = await checkFsPermissions({ stateDir, configPath, sessionsDir }, "en");
    expect(findings).toHaveLength(0);
  });

  it("stateDir 권한 755 → state-dir-permissions warning", async () => {
    await fs.chmod(stateDir, 0o755);
    const findings = await checkFsPermissions({ stateDir, configPath, sessionsDir }, "en");
    expect(findings.some(f => f.checkId === "fs.state-dir-permissions")).toBe(true);
  });

  it("config world-readable(644) → config-world-readable critical", async () => {
    await fs.chmod(configPath, 0o644);
    const findings = await checkFsPermissions({ stateDir, configPath, sessionsDir }, "en");
    expect(findings.some(f => f.checkId === "fs.config-world-readable" && f.severity === "critical")).toBe(true);
  });

  it("config world-writable(666) → config-world-readable critical", async () => {
    await fs.chmod(configPath, 0o666);
    const findings = await checkFsPermissions({ stateDir, configPath, sessionsDir }, "en");
    expect(findings.some(f => f.checkId === "fs.config-world-readable" && f.severity === "critical")).toBe(true);
  });

  it("configPath 존재하지 않음 → path-not-found info (throw 없음)", async () => {
    const missingPath = path.join(tmpDir, "nonexistent.json");
    const findings = await checkFsPermissions({ stateDir, configPath: missingPath, sessionsDir }, "en");
    expect(findings.some(f => f.checkId === "fs.path-not-found" && f.severity === "info")).toBe(true);
  });

  it("sessions dir world-accessible(777) → sessions-dir-permissions warning", async () => {
    await fs.chmod(sessionsDir, 0o777);
    const findings = await checkFsPermissions({ stateDir, configPath, sessionsDir }, "en");
    expect(findings.some(f => f.checkId === "fs.sessions-dir-permissions")).toBe(true);
  });

  it("stateDir symlink → symlink-detected warning", async () => {
    const realDir = path.join(tmpDir, "real-state");
    await fs.mkdir(realDir, { mode: 0o700 });
    const symlinkDir = path.join(tmpDir, "symlink-state");
    await fs.symlink(realDir, symlinkDir);
    const findings = await checkFsPermissions({ stateDir: symlinkDir, configPath, sessionsDir }, "en");
    expect(findings.some(f => f.checkId === "fs.symlink-detected")).toBe(true);
  });
});

describe("T-1644 checkFsPermissions — 설정 언어는 문장만 바꾼다", () => {
  let tmpDir: string;
  let stateDir: string;
  let configPath: string;
  let sessionsDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-fs-audit-locale-");
    stateDir = path.join(tmpDir, "state");
    configPath = path.join(tmpDir, "config.json");
    sessionsDir = path.join(tmpDir, "sessions");
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.writeFile(configPath, "{}", { mode: 0o600 });
    await fs.mkdir(sessionsDir, { mode: 0o700 });
  });

  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  /** Runs one fixture in both languages and checks that only the sentences differ. */
  async function bothLocales() {
    const paths = { stateDir, configPath, sessionsDir };
    const ko = await checkFsPermissions(paths, "ko");
    const en = await checkFsPermissions(paths, "en");
    const shape = (findings: typeof ko) =>
      findings.map(({ message: _message, remediation, ...rest }) => ({ ...rest, hasFix: remediation !== undefined }));
    expect(shape(ko)).toEqual(shape(en));
    ko.forEach((finding, i) => {
      expect(finding.message).toMatch(/[가-힣]/);
      expect(finding.message).not.toBe(en[i]!.message);
      for (const sentence of [finding.message, en[i]!.message]) expect(sentence).toContain(finding.path!);
      if (finding.remediation === undefined) return;
      expect(finding.remediation).toMatch(/[가-힣]/);
      const command = /chmod \S+ .+$/.exec(en[i]!.remediation!)?.[0];
      if (command !== undefined) expect(finding.remediation).toContain(command);
    });
    return { ko, en };
  }

  it.each([
    ["config 0644", async () => fs.chmod(configPath, 0o644), "fs.config-world-readable", "644", "chmod 600"],
    ["config 0620", async () => fs.chmod(configPath, 0o620), "fs.config-world-writable", "620", "chmod 600"],
    ["stateDir 0755", async () => fs.chmod(stateDir, 0o755), "fs.state-dir-permissions", "755", "chmod 700"],
    ["sessions 0777", async () => fs.chmod(sessionsDir, 0o777), "fs.sessions-dir-permissions", "777", "chmod 700"],
  ] as const)("T-1644 C2·C4 %s — 두 언어 문장에 mode·경로·명령이 남는다", async (_name, spoil, checkId, mode, command) => {
    await spoil();
    const { ko, en } = await bothLocales();
    expect(ko.map((f) => f.checkId)).toEqual([checkId]);
    for (const finding of [ko[0]!, en[0]!]) {
      expect(finding.message).toContain(mode);
      expect(finding.remediation).toContain(`${command} ${finding.path}`);
    }
  });

  it("T-1644 C2 상태 폴더·설정 파일이 없음", async () => {
    await cleanupDirAsync(stateDir);
    await cleanupDirAsync(configPath);
    const { ko } = await bothLocales();
    expect(ko.map((f) => f.checkId)).toEqual(["fs.path-not-found", "fs.path-not-found"]);
  });

  it("T-1644 C2·C4 상태 폴더·설정 파일이 symlink", async () => {
    await fs.rename(stateDir, path.join(tmpDir, "real-state"));
    await fs.symlink(path.join(tmpDir, "real-state"), stateDir);
    await fs.rename(configPath, path.join(tmpDir, "real-config.json"));
    await fs.symlink(path.join(tmpDir, "real-config.json"), configPath);
    const { ko } = await bothLocales();
    expect(ko.map((f) => f.checkId)).toEqual(["fs.symlink-detected", "fs.symlink-detected"]);
  });
});

describe("T-1679 checkFsPermissions — 없음은 ENOENT 만, 그 밖은 못 읽음", () => {
  let tmpDir: string;
  let stateDir: string;
  let configPath: string;
  let sessionsDir: string;
  /** A path under a plain file: every `stat` on it fails with ENOTDIR, root included. */
  let underFile: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-fs-audit-unreadable-");
    stateDir = path.join(tmpDir, "state");
    configPath = path.join(tmpDir, "config.json");
    sessionsDir = path.join(tmpDir, "sessions");
    await fs.mkdir(stateDir, { mode: 0o700 });
    await fs.writeFile(configPath, "{}", { mode: 0o600 });
    await fs.mkdir(sessionsDir, { mode: 0o700 });
    await fs.writeFile(path.join(tmpDir, "plain"), "x");
    underFile = path.join(tmpDir, "plain", "child");
  });

  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  const check = (paths: Partial<{ stateDir: string; configPath: string; sessionsDir: string }>, locale: "ko" | "en" = "en") =>
    checkFsPermissions({ stateDir, configPath, sessionsDir, ...paths }, locale);

  it("T-1679 F1 상태 폴더·설정 파일이 없으면 지금처럼 path-not-found(info)이고 못 읽음은 없다", async () => {
    const findings = await check({ stateDir: path.join(tmpDir, "no-state"), configPath: path.join(tmpDir, "no.json") });
    expect(findings.map((f) => [f.checkId, f.severity])).toEqual([
      ["fs.path-not-found", "info"],
      ["fs.path-not-found", "info"],
    ]);
  });

  it("T-1679 F2 sessions 폴더가 없으면 발견이 없다", async () => {
    expect(await check({ sessionsDir: path.join(tmpDir, "no-sessions") })).toEqual([]);
  });

  it.each([
    ["F3 상태 폴더", "stateDir", "stateDirUnreadable"],
    ["F4 설정 파일", "configPath", "configUnreadable"],
    ["F5 sessions 폴더", "sessionsDir", "sessionsDirUnreadable"],
  ] as const)("T-1679 %s 를 stat 하지 못하면(ENOTDIR) path-unreadable 경고 하나다", async (_name, key, sentence) => {
    expect(await check({ [key]: underFile })).toEqual([
      {
        checkId: "fs.path-unreadable",
        severity: "warning",
        message: securityAuditText("en")[sentence]("ENOTDIR", underFile),
        path: underFile,
      },
    ]);
  });

  it.each(["stateDir", "configPath", "sessionsDir"] as const)("T-2329 X4 %s 를 stat 하지 못하면 종료 코드는 2 다", async (key) => {
    expect(auditExitCode(await check({ [key]: underFile }))).toBe(2);
  });

  it("T-1679 F6 순환 링크(ELOOP)는 못 읽음 하나 — symlink·없음 발견을 함께 내지 않는다", async () => {
    const a = path.join(tmpDir, "loop-a");
    const b = path.join(tmpDir, "loop-b");
    await fs.symlink(b, a);
    await fs.symlink(a, b);
    const findings = await check({ stateDir: a });
    expect(findings.map((f) => f.checkId)).toEqual(["fs.path-unreadable"]);
    expect(findings[0]!.message).toContain("ELOOP");
  });

  it("T-1679 F7 끊어진 링크(ENOENT)는 없음이다", async () => {
    const dangling = path.join(tmpDir, "dangling");
    await fs.symlink(path.join(tmpDir, "gone"), dangling);
    const findings = await check({ stateDir: dangling });
    expect(findings.map((f) => f.checkId)).toEqual(["fs.path-not-found"]);
  });

  it.skipIf(process.getuid?.() === 0)("T-1679 F8 권한이 없어 stat 하지 못하면(EACCES) 못 읽음이다", async () => {
    const locked = path.join(tmpDir, "locked");
    await fs.mkdir(locked);
    const hidden = path.join(locked, "config.json");
    await fs.writeFile(hidden, "{}", { mode: 0o600 });
    await fs.chmod(locked, 0o000);
    try {
      const findings = await check({ configPath: hidden });
      expect(findings.map((f) => f.checkId)).toEqual(["fs.path-unreadable"]);
      expect(findings[0]!.message).toContain("EACCES");
    } finally {
      await fs.chmod(locked, 0o700);
    }
  });

  it("T-1679 F9 두 언어는 문장만 다르다", async () => {
    const ko = await check({ stateDir: underFile }, "ko");
    const en = await check({ stateDir: underFile }, "en");
    expect(ko.map(({ message: _message, ...rest }) => rest)).toEqual(en.map(({ message: _message, ...rest }) => rest));
    expect(ko[0]!.message).toMatch(/[가-힣]/);
    expect(ko[0]!.message).not.toBe(en[0]!.message);
  });
});

// T-2337 — the folders are judged like the config file: group counts as someone else.
describe("T-2337 폴더 권한 — 그룹·기타 사용자", () => {
  let tmpDir: string;
  let dir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDirAsync("sponge-fs-audit-group-");
    dir = path.join(tmpDir, "d");
    await fs.mkdir(dir);
  });
  afterEach(async () => {
    await cleanupDirAsync(tmpDir);
  });

  const missing = () => path.join(tmpDir, "none");
  /** Each check over the same folder; what else it reports about the missing paths is left out. */
  const CHECKS = [
    ["fs.state-dir-permissions", (l: "ko" | "en") => checkFsPermissions({ stateDir: dir, configPath: missing(), sessionsDir: missing() }, l)],
    ["fs.sessions-dir-permissions", (l: "ko" | "en") => checkFsPermissions({ stateDir: missing(), configPath: missing(), sessionsDir: dir }, l)],
    ["fs.data-dir-permissions", (l: "ko" | "en") => checkDataDirPermissions([dir], l)],
  ] as const;

  describe.each(CHECKS)("%s", (checkId, run) => {
    const found = async (locale: "ko" | "en") => (await run(locale)).filter((f) => f.checkId.endsWith("-permissions"));

    it.each([0o750, 0o710, 0o720, 0o770, 0o701, 0o755])("SA-05·SA-06 %o — 경고 하나, 문구가 그룹을 말한다", async (mode) => {
      await fs.chmod(dir, mode);
      for (const [locale, group] of [["ko", "그룹"], ["en", "group"]] as const) {
        const findings = await found(locale);
        expect(findings.map((f) => [f.checkId, f.severity, f.path])).toEqual([[checkId, "warning", dir]]);
        for (const word of [group, mode.toString(8), dir]) expect(findings[0]!.message).toContain(word);
        expect(findings[0]!.remediation).toContain(`chmod 700 ${dir}`);
      }
      expect(auditExitCode(await found("en"))).toBe(0);
    });

    it("SA-05 700 — 발견 없음", async () => {
      await fs.chmod(dir, 0o700);
      expect(await found("en")).toEqual([]);
    });
  });

  it("SA-08 넓은 폴더마다 하나씩, 받은 순서대로", async () => {
    const dirs = ["c", "a", "b"].map((name) => path.join(tmpDir, name));
    for (const wide of dirs) {
      await fs.mkdir(wide);
      await fs.chmod(wide, 0o755);
    }
    expect((await checkDataDirPermissions(dirs, "en")).map((f) => f.path)).toEqual(dirs);
  });

  it("SA-09 없는 폴더와 끊어진 링크는 발견이 아니다", async () => {
    const dangling = path.join(tmpDir, "dangling");
    await fs.symlink(missing(), dangling);
    expect(await checkDataDirPermissions([missing(), dangling], "en")).toEqual([]);
  });

  it("SA-11 순환 링크(ELOOP)는 검사하지 못한 것이고 종료 코드는 2 다", async () => {
    const loop = path.join(tmpDir, "loop");
    await fs.symlink(loop, loop);
    for (const locale of ["ko", "en"] as const) {
      const findings = await checkDataDirPermissions([loop], locale);
      expect(findings).toEqual([
        { checkId: "fs.path-unreadable", severity: "warning", message: securityAuditText(locale).dataDirUnreadable("ELOOP", loop), path: loop },
      ]);
      expect(auditExitCode(findings)).toBe(2);
    }
  });
});

// T-1644 C12 (compile-only, never called): `pnpm typecheck` fails if a call without a locale starts to compile.
export const fsAuditWithoutLocale = () =>
  // @ts-expect-error the locale argument is required
  checkFsPermissions({ stateDir: "s", configPath: "c", sessionsDir: "d" });
