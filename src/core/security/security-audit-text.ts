/**
 * core/security/security-audit-text.ts — Everything `sponge security audit` says: the findings and the report frame.
 *
 * The words are in `contracts/copy/<locale>/security-audit.json`; this file only binds them. Each check
 * (`gateway-audit.ts`, `config-audit.ts`, `platform/security/fs-audit.ts`, `hook-audit.ts`) and the command that
 * prints the report take the locale from the caller, so the whole report follows the configured language. Check ids,
 * config keys, env var names and shell commands are the same in both languages.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].securityAudit;
  return {
    nonLoopbackBind: (bindHost: string): string => fillTemplate(c.nonLoopbackBind, { bindHost }),
    /** The fix for a non-loopback bind depends on whether a token already guards it. */
    nonLoopbackBindFix: (hasAuthToken: boolean): string =>
      hasAuthToken ? c.nonLoopbackBindFixWithToken : c.nonLoopbackBindFixWithoutToken,
    /** Only the detected pattern's name goes in — never the secret itself (`SecurityFinding.message`). */
    plainSecret: (patternName: string): string => fillTemplate(c.plainSecret, { patternName }),
    /**
     * The same advice for a key and a bot token: `sponge setup` moves them to the secret store. It does not suggest the
     * environment — a Gateway run as an OS service would lose the key, and a key in the shell profile reaches the
     * children of every shell (T-2338). A file others can reach needs its permissions fixed and the secret replaced.
     */
    plainSecretFix: (configPath: string, exposed: boolean): string =>
      fillTemplate(exposed ? c.plainSecretExposedFix : c.plainSecretFix, { configPath }),
    secretsInFile: (names: string): string => fillTemplate(c.secretsInFile, { names }),
    secretsInFileFix: c.secretsInFileFix,
    secretsFilePermissions: (mode: string, path: string): string => fillTemplate(c.secretsFilePermissions, { mode, path }),
    secretsConfigPlain: (name: string): string => fillTemplate(c.secretsConfigPlain, { name }),
    secretsConfigPlainFix: (configPath: string): string => fillTemplate(c.secretsConfigPlainFix, { configPath }),
    secretsConfigUnused: (names: string): string => fillTemplate(c.secretsConfigUnused, { names }),
    secretsConfigUnusedFix: (configPath: string): string => fillTemplate(c.secretsConfigUnusedFix, { configPath }),
    secretsUnreadable: (path: string): string => fillTemplate(c.secretsUnreadable, { path }),
    stateDirNotFound: (path: string): string => fillTemplate(c.stateDirNotFound, { path }),
    stateDirSymlink: (path: string): string => fillTemplate(c.stateDirSymlink, { path }),
    stateDirSymlinkFix: c.stateDirSymlinkFix,
    /** `mode` is the permission bits already written in octal. */
    stateDirPermissions: (mode: string, path: string): string => fillTemplate(c.stateDirPermissions, { mode, path }),
    /** `code` is the OS error code (`EACCES`, ...), the same in both languages. */
    stateDirUnreadable: (code: string, path: string): string => fillTemplate(c.stateDirUnreadable, { code, path }),
    /** The config is there but its content could not be used; `reason` is already worded in this locale. */
    configContentUnchecked: (reason: string, path: string): string =>
      fillTemplate(c.configContentUnchecked, { reason, path }),
    configNotFound: (path: string): string => fillTemplate(c.configNotFound, { path }),
    configSymlink: (path: string): string => fillTemplate(c.configSymlink, { path }),
    configWorldReadable: (mode: string, path: string): string => fillTemplate(c.configWorldReadable, { mode, path }),
    configWorldWritable: (mode: string, path: string): string => fillTemplate(c.configWorldWritable, { mode, path }),
    configUnreadable: (code: string, path: string): string => fillTemplate(c.configUnreadable, { code, path }),
    sessionsDirPermissions: (mode: string, path: string): string =>
      fillTemplate(c.sessionsDirPermissions, { mode, path }),
    sessionsDirUnreadable: (code: string, path: string): string =>
      fillTemplate(c.sessionsDirUnreadable, { code, path }),
    dataDirPermissions: (mode: string, path: string): string => fillTemplate(c.dataDirPermissions, { mode, path }),
    dataDirUnreadable: (code: string, path: string): string => fillTemplate(c.dataDirUnreadable, { code, path }),
    hookWorldWritable: (mode: string, path: string): string => fillTemplate(c.hookWorldWritable, { mode, path }),
    hookNotExecutable: (path: string): string => fillTemplate(c.hookNotExecutable, { path }),
    hookUnreadable: (code: string, path: string): string => fillTemplate(c.hookUnreadable, { code, path }),
    hookDirUnreadable: (code: string, path: string): string => fillTemplate(c.hookDirUnreadable, { code, path }),
    /** A fix that is one shell command; the command itself is not translated. */
    runFix: (command: string): string => fillTemplate(c.runFix, { command }),
    reportTitle: (timestamp: string): string => fillTemplate(c.reportTitle, { timestamp }),
    noIssues: c.noIssues,
    summary: (critical: number, warning: number, info: number): string =>
      fillTemplate(c.summary, { critical: String(critical), warning: String(warning), info: String(info) }),
    criticalExit: c.criticalExit,
    uncheckedExit: c.uncheckedExit,
  };
}

const BY_LOCALE = mapLocales(build);

export const securityAuditText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];
