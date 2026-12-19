/**
 * adapters/providers/claudecode/claudecode-text.ts
 *
 * Why a claudecode run could not start or was stopped — these become the error message of the run and
 * reach the user as they are. The recovery command and the CLI's own output are inserted unchanged.
 *
 * The words are in `contracts/copy/<locale>/claudecode.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].claudecode;
  return {
    runFailed: (result: string): string => fillTemplate(c.runFailed, { result }),
    cliNotFound: c.cliNotFound,
    workingDirMissing: c.workingDirMissing,
    // The detail suffix is appended only when the process printed something.
    exitedUnexpectedly: (code: string, detail: string): string =>
      fillTemplate(c.exitedUnexpectedly, { code }) + (detail ? fillTemplate(c.exitedDetail, { detail }) : ""),
    endedWithoutResult: (detail: string): string =>
      c.endedWithoutResult + (detail ? fillTemplate(c.exitedDetail, { detail }) : ""),
    toolsExposedInToollessRun: c.toolsExposedInToollessRun,
    mcpNeedsAuth: c.mcpNeedsAuth,
    mcpConnectFailed: c.mcpConnectFailed,
    noSpongeTools: c.noSpongeTools,
    foreignToolsExposed: c.foreignToolsExposed,
    initUnverified: c.initUnverified,
  };
}

const BY_LOCALE = mapLocales(build);

export const claudecodeText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];
