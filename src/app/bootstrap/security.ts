import { loadToolPolicyConfig } from "../../platform/config/tool-policy-config.js";
import { getDefaultToolPolicyConfigPath, getDefaultUserHooksDir } from "../../platform/config/security-config-paths.js";
import { GlobToolPolicy } from "../security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../security/tool-policy-engine.js";
import { CredentialMonitor } from "../security/credential-monitor.js";
import { InjectionWritePolicy } from "../security/injection-write-policy.js";
import { ManagedNamesPolicy } from "../security/policies/managed-names-policy.js";
import { loadHookPlugins } from "../hooks/hook-loader.js";
import { HookRegistry } from "../hooks/hook-registry.js";
import type { PolicyRule } from "../../contracts/security/tool-policy.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

export interface SecurityBundle {
  toolPolicy: LayeredToolPolicyEngine;
  /**
   * The rules the engine's global layer was built with (the same array). The session executor hides the
   * tools they deny from each session's tool list (T-567).
   */
  globalToolRules: readonly PolicyRule[];
  credentialMonitor: CredentialMonitor;
  hookRegistry: HookRegistry;
}

/**
 * The inputs of the production tool-policy assembly, with the config file already read.
 * `assembleToolPolicy` is pure in these; `createSecurityBundle` is the only caller that reads them
 * from disk. Tests that need the production engine call `assembleToolPolicy` directly instead of
 * copying the constructor call — the copies drifted from production three times before 2026-10-19.
 */
export interface ToolPolicyAssembly {
  /** `tool-policy.yaml` `rules` — the global layer. */
  rules: readonly PolicyRule[];
  injectionScan?: InjectionScanConfig;
  /**
   * The real-path-resolved user home. It is the reference for `DeleteGuardPolicy`'s critical-path
   * decision (spec PM-14, decision E, 2026-09-28) and the base the denied-log `targets` are collapsed
   * against. The caller in `entrypoints/gateway/start.ts` computes it with `realpathOrSelf(homedir())`.
   */
  userHome: string;
  /**
   * The skeleton names a project's user holds (`SkeletonNames.held`), throwing on an IO error — the managed-names
   * check refuses a managed-file call when it throws (T-1718). The gateway builds the engine before the project
   * records exist, so it passes a lookup that reads a cell filled once they do (`assembly/foundation.ts`).
   */
  heldNames: (projectId: string) => readonly string[] | undefined;
  /** The engine logs under `component: "tool-policy"`; the child is made here so every policy shares it. */
  logger: StructuredLogger;
}

/** The production policy engine — every pre-check wired, nothing optional. */
export function assembleToolPolicy(assembly: ToolPolicyAssembly): LayeredToolPolicyEngine {
  const securityLogger = assembly.logger.child({ component: "tool-policy" });
  return new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy(assembly.rules),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    logger: securityLogger,
    injectionWritePolicy: new InjectionWritePolicy(assembly.injectionScan, securityLogger),
    pathBoundaryPolicy: new PathBoundaryPolicy(securityLogger, assembly.userHome),
    deleteGuardPolicy: new DeleteGuardPolicy(securityLogger, assembly.userHome),
    managedNamesPolicy: new ManagedNamesPolicy(assembly.heldNames, securityLogger),
  });
}

export async function createSecurityBundle(
  logger: StructuredLogger,
  options: {
    injectionScan?: InjectionScanConfig;
    /** See `ToolPolicyAssembly.userHome`. */
    userHome: string;
    /** See `ToolPolicyAssembly.heldNames`. */
    heldNames: (projectId: string) => readonly string[] | undefined;
  },
): Promise<SecurityBundle> {
  // An invalid config throws `ToolPolicyValidationError` unchanged; the entry point decides whether to exit.
  const toolPolicyConfig = loadToolPolicyConfig(getDefaultToolPolicyConfigPath());

  const toolPolicy = assembleToolPolicy({
    rules: toolPolicyConfig.rules,
    injectionScan: options.injectionScan,
    userHome: options.userHome,
    heldNames: options.heldNames,
    logger,
  });

  const credentialMonitor = new CredentialMonitor(
    logger.child({ component: "credential-monitor" }),
  );
  const userHooks = await loadHookPlugins({
    userHooksDir: getDefaultUserHooksDir(),
    logger: logger.child({ component: "hook-loader" }),
  });
  const hookRegistry = new HookRegistry(
    userHooks,
    logger.child({ component: "hook-registry" }),
  );

  return {
    toolPolicy,
    globalToolRules: toolPolicyConfig.rules,
    credentialMonitor,
    hookRegistry,
  };
}
