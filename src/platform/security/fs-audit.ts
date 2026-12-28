import fs from "node:fs/promises";
import { CONFIG_EXPOSED_CHECK_ID, UNCHECKED_CHECK_ID, type SecurityFinding } from "../../contracts/security/audit.js";
import type { Locale } from "../../contracts/config/locale.js";
import { securityAuditText } from "../../core/security/security-audit-text.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";
import { isNotFound } from "../fs/errors.js";

export interface FsAuditPaths {
  stateDir: string;
  configPath: string;
  sessionsDir: string;
}

/**
 * What `stat` could learn about a path. Only `ENOENT` is "missing" (a link whose target is gone included);
 * any other failure is "unreadable", so the report never calls a path it could not look at absent or fine.
 */
type PathStat =
  | { readonly kind: "found"; readonly mode: number; readonly isSymlink: boolean }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly code: string };

async function statPath(p: string): Promise<PathStat> {
  try {
    const lstat = await fs.lstat(p);
    const isSymlink = lstat.isSymbolicLink();
    const stat = isSymlink ? await fs.stat(p) : lstat;
    return { kind: "found", mode: stat.mode & 0o777, isSymlink };
  } catch (err) {
    if (isNotFound(err)) return { kind: "missing" };
    return { kind: "unreadable", code: errorCode(err) ?? errorMessage(err) };
  }
}

/** No remediation: the fix depends on why the path could not be read. */
function unreadableFinding(path: string, message: string): SecurityFinding {
  return { checkId: UNCHECKED_CHECK_ID.path, severity: "warning", message, path };
}

/** What a folder must not give to anyone but its owner; the same bits `narrowToOwner` takes away. */
const NOT_OWNER_ONLY = 0o077;

/** The file permission findings, worded in `locale` (the configured language). */
export async function checkFsPermissions(paths: FsAuditPaths, locale: Locale): Promise<SecurityFinding[]> {
  const text = securityAuditText(locale);
  const findings: SecurityFinding[] = [];

  // state dir — target 700
  const stateInfo = await statPath(paths.stateDir);
  if (stateInfo.kind === "unreadable") {
    findings.push(unreadableFinding(paths.stateDir, text.stateDirUnreadable(stateInfo.code, paths.stateDir)));
  } else if (stateInfo.kind === "missing") {
    findings.push({
      checkId: "fs.path-not-found",
      severity: "info",
      message: text.stateDirNotFound(paths.stateDir),
      path: paths.stateDir,
    });
  } else {
    if (stateInfo.isSymlink) {
      findings.push({
        checkId: "fs.symlink-detected",
        severity: "warning",
        message: text.stateDirSymlink(paths.stateDir),
        path: paths.stateDir,
        remediation: text.stateDirSymlinkFix,
      });
    }
    if (stateInfo.mode & NOT_OWNER_ONLY) {
      findings.push({
        checkId: "fs.state-dir-permissions",
        severity: "warning",
        message: text.stateDirPermissions(stateInfo.mode.toString(8), paths.stateDir),
        path: paths.stateDir,
        remediation: text.runFix(`chmod 700 ${paths.stateDir}`),
      });
    }
  }

  // config file — target 600
  const cfgInfo = await statPath(paths.configPath);
  if (cfgInfo.kind === "unreadable") {
    findings.push(unreadableFinding(paths.configPath, text.configUnreadable(cfgInfo.code, paths.configPath)));
  } else if (cfgInfo.kind === "missing") {
    findings.push({
      checkId: "fs.path-not-found",
      severity: "info",
      message: text.configNotFound(paths.configPath),
      path: paths.configPath,
    });
  } else {
    if (cfgInfo.isSymlink) {
      findings.push({
        checkId: "fs.symlink-detected",
        severity: "warning",
        message: text.configSymlink(paths.configPath),
        path: paths.configPath,
      });
    }
    if (cfgInfo.mode & 0o044) {
      findings.push({
        checkId: CONFIG_EXPOSED_CHECK_ID.readable,
        severity: "critical",
        message: text.configWorldReadable(cfgInfo.mode.toString(8), paths.configPath),
        path: paths.configPath,
        remediation: text.runFix(`chmod 600 ${paths.configPath}`),
      });
    } else if (cfgInfo.mode & 0o022) {
      findings.push({
        checkId: CONFIG_EXPOSED_CHECK_ID.writable,
        severity: "critical",
        message: text.configWorldWritable(cfgInfo.mode.toString(8), paths.configPath),
        path: paths.configPath,
        remediation: text.runFix(`chmod 600 ${paths.configPath}`),
      });
    }
  }

  // sessions dir — warn if group/others can reach it; a missing one is normal before the first conversation
  const sessInfo = await statPath(paths.sessionsDir);
  if (sessInfo.kind === "unreadable") {
    findings.push(unreadableFinding(paths.sessionsDir, text.sessionsDirUnreadable(sessInfo.code, paths.sessionsDir)));
  } else if (sessInfo.kind === "found" && sessInfo.mode & NOT_OWNER_ONLY) {
    findings.push({
      checkId: "fs.sessions-dir-permissions",
      severity: "warning",
      message: text.sessionsDirPermissions(sessInfo.mode.toString(8), paths.sessionsDir),
      path: paths.sessionsDir,
      remediation: text.runFix(`chmod 700 ${paths.sessionsDir}`),
    });
  }

  return findings;
}

/**
 * One warning for each of sponge's top folders that group or other users can reach (T-2337), in the given order and
 * worded in `locale`. A missing folder is normal — sponge makes it when it first needs it.
 */
export async function checkDataDirPermissions(dirs: readonly string[], locale: Locale): Promise<SecurityFinding[]> {
  const text = securityAuditText(locale);
  const findings: SecurityFinding[] = [];
  for (const dir of dirs) {
    const info = await statPath(dir);
    if (info.kind === "unreadable") {
      findings.push(unreadableFinding(dir, text.dataDirUnreadable(info.code, dir)));
    } else if (info.kind === "found" && info.mode & NOT_OWNER_ONLY) {
      findings.push({
        checkId: "fs.data-dir-permissions",
        severity: "warning",
        message: text.dataDirPermissions(info.mode.toString(8), dir),
        path: dir,
        remediation: text.runFix(`chmod 700 ${dir}`),
      });
    }
  }
  return findings;
}
