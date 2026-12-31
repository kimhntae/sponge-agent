import {
  CONFIG_EXPOSED_CHECK_ID,
  UNCHECKED_CHECK_ID,
  type SecurityAuditReport,
  type SecurityFinding,
} from "../../contracts/security/audit.js";
import type { Locale } from "../../contracts/config/locale.js";
import { parseGatewayAccessConfig } from "../../contracts/config/gateway-config.js";
import { checkConfigSecrets } from "../../core/security/config-audit.js";
import {
  checkGatewayConfig,
  checkUnreadConfigExposure,
  type GatewayEnvShape,
} from "../../core/security/gateway-audit.js";
import { securityAuditText } from "../../core/security/security-audit-text.js";
import { describeCorruptReason, readConfigFile, type ConfigCorruptReason } from "../config/config-file.js";
import {
  getDefaultSessionsDir,
  getDefaultStatDir,
  getDefaultUserHooksDir,
} from "../config/security-config-paths.js";
import { getDefaultConfigPath, getDefaultDataLayout } from "../config/default-paths.js";
import { resolveGatewayAccess } from "../config/env.js";
import { checkDataDirPermissions, checkFsPermissions } from "./fs-audit.js";
import { checkStoredSecrets } from "./secret-audit.js";
import { checkHookFiles } from "./hook-audit.js";

export interface AuditOptions {
  /** The language every finding is worded in — the entrypoint's configured locale. */
  locale: Locale;
  configPath?: string;
  /** Gateway port — the caller (entrypoint) reads it from the env and injects it. */
  gatewayPort?: number;
  /**
   * Gateway env-var overrides (`SPONGE_HOST`, `SPONGE_GATEWAY_TOKEN`) — the entrypoint reads them
   * and injects them. They win over config the same way they do for the running gateway.
   */
  gatewayEnv?: { host?: string; authToken?: string };
}

/** The bind address and whether a token guards it, resolved the way the running gateway resolves them. */
function gatewayAccessShape(
  gatewayEnv: AuditOptions["gatewayEnv"],
  config: Record<string, unknown>,
): Pick<GatewayEnvShape, "bindHost" | "hasAuthToken"> {
  const { host, authToken } = resolveGatewayAccess(gatewayEnv ?? {}, parseGatewayAccessConfig(config));
  return {
    hasAuthToken: typeof authToken === "string" && authToken.length > 0,
    ...(host !== undefined ? { bindHost: host } : {}),
  };
}

const CONFIG_EXPOSED: ReadonlySet<string> = new Set(Object.values(CONFIG_EXPOSED_CHECK_ID));

/** The checks that judge what the config says: plain-text secrets, and the gateway settings it resolves to. */
function checkConfigContent(
  config: Record<string, unknown>,
  configPath: string,
  exposed: boolean,
  opts: AuditOptions,
): SecurityFinding[] {
  return [
    ...checkConfigSecrets(config, configPath, opts.locale, exposed),
    // Reflects the actual gateway settings, env overrides included.
    ...checkGatewayConfig(
      { port: opts.gatewayPort ?? 3000, ...gatewayAccessShape(opts.gatewayEnv, config) },
      opts.locale,
    ),
  ];
}

/**
 * Says the config is there but unreadable or corrupt, so the content checks did not run. They are not run on an empty
 * config: that would report on settings nobody looked at. Only what the env proves by itself is judged next to it
 * (`checkUnreadConfigExposure`).
 */
function configContentUnchecked(reason: ConfigCorruptReason, configPath: string, locale: Locale): SecurityFinding {
  return {
    checkId: UNCHECKED_CHECK_ID.config,
    severity: "warning",
    message: securityAuditText(locale).configContentUnchecked(describeCorruptReason(reason, locale), configPath),
    path: configPath,
  };
}

export async function runSecurityAudit(opts: AuditOptions): Promise<SecurityAuditReport> {
  const configPath = opts.configPath ?? getDefaultConfigPath();

  const read = await readConfigFile(configPath);
  // Judged before the content: whether other users can reach the file decides how serious a secret in it is.
  const fsFindings = await checkFsPermissions(
    { stateDir: getDefaultStatDir(), configPath, sessionsDir: getDefaultSessionsDir() },
    opts.locale,
  );
  const layout = getDefaultDataLayout();
  const { root, configDir, projectsDir, sharedDir } = layout;
  const dataDirFindings = await checkDataDirPermissions([root, configDir, projectsDir, sharedDir], opts.locale);
  const exposed = fsFindings.some((f) => CONFIG_EXPOSED.has(f.checkId));

  const allFindings: SecurityFinding[] = [
    // A missing config is normal and is judged as empty (`fs.path-not-found` says it is missing).
    ...(read.kind === "corrupt"
      ? [
          configContentUnchecked(read.reason, configPath, opts.locale),
          ...checkUnreadConfigExposure(gatewayAccessShape(opts.gatewayEnv, {}), opts.locale),
        ]
      : checkConfigContent(read.kind === "ok" ? read.config : {}, configPath, exposed, opts)),
    ...fsFindings,
    ...dataDirFindings,
    ...(await checkStoredSecrets({ layout, config: read.kind === "ok" ? read.config : {}, configPath }, opts.locale)),
    ...(await checkHookFiles(getDefaultUserHooksDir(), opts.locale)),
  ];

  const summary = { critical: 0, warning: 0, info: 0 };
  for (const f of allFindings) summary[f.severity]++;

  return {
    findings: allFindings,
    summary,
    timestamp: new Date().toISOString(),
  };
}
