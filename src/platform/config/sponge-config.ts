import { applyMergePatch } from "../../core/config/merge-patch.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { readConfigFile, updateConfig } from "./config-file.js";

/**
 * Read-only load for readers outside Gateway startup (RPC handlers, agent profiles). On corruption, it logs
 * a warning and continues with `{}`. Gateway startup does not use it: it reads `readConfigSnapshot` once and
 * refuses a corrupt file. Writers reject corrupt files through `updateConfig`. The security audit does not use it
 * either: it must tell a corrupt file from an empty one (`readConfigFile`).
 */
export async function loadSpongeConfig(
  configPath: string,
  options: { logger?: StructuredLogger } = {},
): Promise<Record<string, unknown>> {
  const result = await readConfigFile(configPath);
  if (result.kind === "ok") return result.config;
  if (result.kind === "corrupt") {
    options.logger?.warn("config.corrupt_read", { path: configPath, reason: result.reason });
  }
  return {};
}

export async function patchSpongeConfig(
  configPath: string,
  patch: Record<string, unknown>,
  options: { logger?: StructuredLogger } = {},
): Promise<Record<string, unknown>> {
  // TODO: Field restriction based on an allowlist is needed once a web control UI is introduced
  // The file holds secrets (API keys, tokens): `updateConfig` writes it atomically with owner-only permissions.
  // RFC 7396 merge, so a patch naming one nested field keeps its siblings (`core/config/merge-patch.ts`).
  return updateConfig(configPath, (current) => applyMergePatch(current, patch), options);
}
