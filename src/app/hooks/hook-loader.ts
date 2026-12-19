/**
 * app/hooks/hook-loader.ts
 *
 * Discovers and dynamically imports ESM hook plugins from the user hooks
 * directory (~/.sponge/config/hooks/) — the only place hooks are loaded from.
 *
 * `<cwd>/hooks/` is NOT loaded and not consulted at all: it depends on where the
 * gateway was started, so a repository file could run as a hook in-process.
 * File order within the directory: alphabetical (sorted readdir). Each hook is listed as `user:<file name>`;
 * the prefix keeps a file name apart from a built-in hook's name.
 *
 * SECURITY NOTE: Hook files run in-process with full Node.js permissions.
 * Trust hook files the same way you trust project source code.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { HookHandler } from "../../contracts/hooks/hook-types.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { RegisteredHook } from "./hook-registry.js";

export interface HookLoaderOptions {
  userHooksDir: string;
  logger?: StructuredLogger;
}

/**
 * Loads all hook plugins from userHooksDir only.
 * A missing directory is silently skipped; any other directory read failure is logged and skipped.
 * Modules without a valid function default export are skipped with a warning.
 */
export async function loadHookPlugins(options: HookLoaderOptions): Promise<RegisteredHook[]> {
  const hooks: RegisteredHook[] = [];
  await loadFromDir(options.userHooksDir, hooks, options.logger);
  return hooks;
}

async function listHookFiles(dir: string, logger: StructuredLogger | undefined): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err: unknown) {
    // A missing hooks directory is normal (not installed): an empty list, silently.
    // Any other failure (permissions, not a directory) means hooks silently stop loading, so it is
    // logged. It still does not stop startup, matching the per-hook "warn and continue" contract.
    const code = errorCode(err);
    if (code !== "ENOENT") logger?.warn("hooks.dir_unreadable", { dir, code: code ?? "UNKNOWN" });
    return [];
  }
  return entries
    .filter((e) => e.isFile() && (e.name.endsWith(".js") || e.name.endsWith(".mjs")))
    .map((e) => path.join(dir, e.name))
    .sort();
}

async function loadFromDir(
  dir: string,
  out: RegisteredHook[],
  logger: StructuredLogger | undefined,
): Promise<void> {
  // A missing directory is normal (not installed): skip it silently as an empty list.
  const files = await listHookFiles(dir, logger);

  for (const filePath of files) {
    try {
      const fileUrl = pathToFileURL(filePath).href;
      const mod = await import(fileUrl) as { default?: unknown };
      if (typeof mod.default !== "function") {
        logger?.warn("hook.loader.skipped", {
          filePath,
          reason: "default export is not a function",
        });
        continue;
      }
      out.push({ name: `user:${path.basename(filePath)}`, handler: mod.default as HookHandler });
      logger?.info("hook.loader.loaded", { filePath });
    } catch (err) {
      logger?.warn("hook.loader.skipped", {
        filePath,
        reason: errorMessage(err),
      });
    }
  }
}
