import type { SecurityFinding } from "../../contracts/security/audit.js";
import type { Locale } from "../../contracts/config/locale.js";
import { isLoopbackHost } from "./loopback.js";
import { securityAuditText } from "./security-audit-text.js";

export interface GatewayEnvShape {
  port: number;
  hasAuthToken: boolean;
  hasRateLimit: boolean;
  /** The WS bind address. When unspecified, the runtime default (127.0.0.1) is assumed. */
  bindHost?: string;
}

/** A non-loopback bind means remote exposure. If it is left open without a token, it is critical. */
function bindExposure(env: Pick<GatewayEnvShape, "bindHost" | "hasAuthToken">, locale: Locale): SecurityFinding[] {
  const bindHost = env.bindHost ?? "127.0.0.1";
  if (isLoopbackHost(bindHost)) return [];
  const text = securityAuditText(locale);
  return [
    {
      checkId: "gateway.non-loopback-bind",
      severity: env.hasAuthToken ? "warning" : "critical",
      message: text.nonLoopbackBind(bindHost),
      remediation: text.nonLoopbackBindFix(env.hasAuthToken),
    },
  ];
}

/**
 * What the env alone proves when the config could not be read: a non-loopback bind with no token in the env is a
 * risk whatever the config says. `env` holds only what the env vars give. Nothing else is judged — how serious a
 * bind with a token is, and the missing-token and rate-limit findings, are left to a readable config.
 */
export function checkUnreadConfigExposure(
  env: Pick<GatewayEnvShape, "bindHost" | "hasAuthToken">,
  locale: Locale,
): SecurityFinding[] {
  return env.hasAuthToken ? [] : bindExposure(env, locale);
}

/** The gateway findings, worded in `locale` (the configured language — T-1555). */
export function checkGatewayConfig(env: GatewayEnvShape, locale: Locale): SecurityFinding[] {
  const text = securityAuditText(locale);
  const findings: SecurityFinding[] = bindExposure(env, locale);

  if (!env.hasAuthToken) {
    findings.push({
      checkId: "gateway.no-auth-token",
      severity: "warning",
      message: text.noAuthToken,
      remediation: text.noAuthTokenFix,
    });
  }

  if (!env.hasRateLimit) {
    findings.push({
      checkId: "gateway.no-rate-limit",
      severity: "info",
      message: text.noRateLimit,
    });
  }

  return findings;
}
