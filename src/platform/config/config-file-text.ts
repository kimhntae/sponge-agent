/**
 * platform/config/config-file-text.ts — What the user is told about a config file this build cannot use or change.
 *
 * The words are in `contracts/copy/<locale>/config-file.json`;
 * this file only binds them. The reason is worded from a structured value (`ConfigCorruptReason`), never from the
 * parser's own message — that message quotes a fragment of the file, and the file holds API keys.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].configFile;
  return {
    // The syntax-error sentences are not bound here: `describeJsonSyntaxPosition` words them for every JSON file.
    reason: {
      notObject: c.reason.notObject,
      refused: (code: string): string => fillTemplate(c.reason.refused, { code }),
    },
    /** One line for a corrupt config: the Gateway refuses to start on it. */
    startRefused: (configPath: string, reason: string): string => fillTemplate(c.startRefused, { configPath, reason }),
    /** One line for why the setup wizard is not started on top of a corrupt config. */
    setupBlocked: (configPath: string, reason: string): string =>
      fillTemplate(c.setupBlocked, { configPath, reason }),
    /** A write refused because the existing config is corrupt. */
    writeRejected: (configPath: string, reason: string, backupPath: string | undefined): string =>
      backupPath
        ? fillTemplate(c.writeRejected, { configPath, reason, backupPath })
        : fillTemplate(c.writeRejectedNoBackup, { configPath, reason }),
    // A read refused by the OS (the kernel seal of a conversation's shell, or file permissions) is not corruption:
    // these sentences leave the file alone and never ask the user to fix or delete it.
    /** One line for a config this process may not read: the Gateway does not start. */
    startRefusedSealed: (configPath: string, reason: string): string =>
      fillTemplate(c.startRefusedSealed, { configPath, reason }),
    /** One line for why the setup wizard is not started on a config this process may not read. */
    setupBlockedSealed: (configPath: string, reason: string): string =>
      fillTemplate(c.setupBlockedSealed, { configPath, reason }),
    /** A write refused because the existing config may not be read. */
    writeRejectedSealed: (configPath: string, reason: string): string =>
      fillTemplate(c.writeRejectedSealed, { configPath, reason }),
    /** One line for why the setup wizard is not started on a config a newer build wrote. */
    setupBlockedNewer: (configPath: string, found: number, known: number): string =>
      fillTemplate(c.setupBlockedNewer, { configPath, found: String(found), known: String(known) }),
    /** A write refused because a newer build wrote the config. */
    writeRejectedNewer: (configPath: string, found: number, known: number): string =>
      fillTemplate(c.writeRejectedNewer, { configPath, found: String(found), known: String(known) }),
  };
}

const BY_LOCALE = mapLocales(build);

export const configFileText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];
