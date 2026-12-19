/**
 * platform/config/security-config-paths.ts
 *
 * Canonical path helpers for security-related config.
 * The path rules originate in `core/config/data-layout.ts`.
 * This file is an accessor for the default data folder.
 */
import { getDefaultDataLayout } from "./default-paths.js";

/**
 * Returns the default path for the tool-policy YAML config file.
 * Default: ~/.sponge/config/tool-policy.yaml
 * Override: $SPONGE_DATA_DIR/tool-policy.yaml
 */
export function getDefaultToolPolicyConfigPath(): string {
  return getDefaultDataLayout().toolPolicyFile;
}

/**
 * Returns the default directory for user-installed hook plugins.
 * Default: ~/.sponge/config/hooks/
 * Override: $SPONGE_DATA_DIR/hooks/
 */
export function getDefaultUserHooksDir(): string {
  return getDefaultDataLayout().userHooksDir;
}

export function getDefaultSessionsDir(): string {
  return getDefaultDataLayout().auditSessionsDir;
}

export function getDefaultStatDir(): string {
  return getDefaultDataLayout().auditStateDir;
}
