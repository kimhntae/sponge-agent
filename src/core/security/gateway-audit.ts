import type { SecurityFinding } from "../../contracts/security/audit.js";
import type { Locale } from "../../contracts/config/locale.js";
import { isLoopbackHost } from "./loopback.js";
import { securityAuditText } from "./security-audit-text.js";

export interface GatewayEnvShape {
  port: number;
  hasAuthToken: boolean;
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
 * bind with a token is, is left to a readable config.
 */
export function checkUnreadConfigExposure(
  env: Pick<GatewayEnvShape, "bindHost" | "hasAuthToken">,
  locale: Locale,
): SecurityFinding[] {
  return env.hasAuthToken ? [] : bindExposure(env, locale);
}

/**
 * The gateway findings, worded in `locale` (the configured language — T-1555). A missing token is said only as part of
 * an exposed bind: on loopback the user has nothing to do, since local clients are always trusted.
 */
export function checkGatewayConfig(env: GatewayEnvShape, locale: Locale): SecurityFinding[] {
  return bindExposure(env, locale);
}
