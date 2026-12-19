/**
 * app/security/protected-set-auditor.ts
 *
 * Post-run audit of the protected set (settings, hooks) — two-point hook subscriber for defense G4.
 *
 * Takes a hash snapshot at `before_run` and compares it at `after_run` — the same two points and purpose as
 * `app/projects/write-guard-recorder.ts`, a safety net that catches indirect protected-set bypass changes.
 * G1 (`ProtectedConfigHooksPolicy` + `denyWritePaths`) deterministically blocks **direct** writes, but an
 * indirect path, where the agent creates and runs a script, passes G1 because no protected path appears
 * in the tool-call arguments. This hook covers that gap.
 *
 * **Only the global protected set is audited** (user hooks dir, global config, tool-policy.yaml).
 * The repo-local `sponge.config.json` path differs per project, and `before_run`/`after_run` receive only
 * a `sessionKey`, which cannot resolve it without a project manifest lookup, so this change leaves that
 * reduction as Out of Scope. (G1's deterministic block already covers repo-local, so this audit is
 * defense in depth for G1's blind spot (indirect paths), not the only line of defense.)
 *
 * **The project manifest is not audited** (since 2026-11-25, T-1506). It was, for its permission fields only:
 * the tool profile was the last one, and it was retired. Hashing the whole file was rejected before — the
 * distillation cron's `distilledUntil` update overlapping a user run would false-positive every time. The
 * file stays out of write reach on its own (its folder is sealed and write-denied — `protected-paths.ts`).
 *
 * **Never aborts a run** (same hook-error absorption contract as `write-guard-recorder.ts`).
 * On detection, writes a structured `critical` (error level) log, and if `notify` is present, sends a
 * warning to the user channel. **It does not wait** (fire-and-forget). Even if the alert is late or fails,
 * `after_run` finishes at once. It does not handle run failure or roll back (requirement: alert only).
 * The response has already been sent by the time of `after_run`.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { protectedSetText } from "./protected-set-text.js";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { HookHandler } from "../../contracts/hooks/hook-types.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

export type ProtectedSetAuditorOptions = {
  /** Absolute paths of individual files to audit (e.g., global `sponge.config.json`). */
  readonly configPaths: readonly string[];
  /**
   * Absolute directory paths to audit (e.g., `userHooksDir`).
   * Non-recursive: only top-level files are hashed.
   */
  readonly hookDirs: readonly string[];
  readonly logger: StructuredLogger;
  /**
   * Warning sent to the user channel on a hit. The target must be resolved at call time, since the channel
   * and WS server are assembled later than this hook (a forward-reference closure from the gateway).
   * If not injected, only a log is written.
   */
  readonly notify?: (sessionKey: string, text: string) => Promise<void>;
  /** The display language of the warning. */
  readonly locale: Locale;
};

/** Alert text. Does not include raw paths or file contents (this text goes out to the channel). */
function alertText(targets: readonly string[], locale: Locale): string {
  const labels = targets.map((t) => path.basename(t));
  return protectedSetText(locale).alert([...new Set(labels)].join(", "));
}

/**
 * Content hash of one file. `null` if missing: existence is part of the state,
 * so creation and deletion both count as changes.
 */
async function hashFile(filePath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(filePath);
    return crypto.createHash("sha256").update(content).digest("hex");
  } catch {
    // intentional: a missing or unreadable file is the "no content" state; the audit is not aborted.
    return null;
  }
}

/**
 * Combines the top-level file list of a directory and each file's hash into one signature
 * (sorted, so the order does not matter).
 */
async function hashDir(dirPath: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = (await fs.readdir(dirPath, { withFileTypes: true }))
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    // intentional: a missing directory is the "no hooks" state — normal.
    return null;
  }
  const parts: string[] = [];
  for (const name of entries) {
    const hash = await hashFile(path.join(dirPath, name));
    parts.push(`${name}:${hash ?? "∅"}`);
  }
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex");
}

async function snapshot(
  opts: Pick<ProtectedSetAuditorOptions, "configPaths" | "hookDirs">,
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  for (const p of opts.configPaths) result.set(p, await hashFile(p));
  for (const d of opts.hookDirs) result.set(d, await hashDir(d));
  return result;
}

export function createProtectedSetAuditor(options: ProtectedSetAuditorOptions): HookHandler {
  const { logger, notify } = options;
  // runId → snapshot taken at start. If after_run arrives without before_run, the lookup fails, and that
  // is quietly skipped as "not comparable" (A-5) — it is not an error.
  const snapshots = new Map<string, Map<string, string | null>>();

  // Alerts are not awaited — holding after_run would tie the run's end to channel delivery.
  // A synchronous throw is also wrapped in the Promise and absorbed by the same path (log).
  const sendAlert = (runId: string, sessionKey: string, targets: readonly string[]): void => {
    if (!notify) {
      logger.warn("protected_set.alert_unbound", { runId, sessionKey });
      return;
    }
    void Promise.resolve()
      .then(() => notify(sessionKey, alertText(targets, options.locale)))
      .then(
        () => logger.info("protected_set.alert_sent", { runId, sessionKey }),
        (err: unknown) =>
          logger.warn("protected_set.alert_failed", {
            runId,
            sessionKey,
            reason: errorMessage(err),
          }),
      );
  };

  return async (ctx) => {
    if (ctx.point === "before_run") {
      try {
        snapshots.set(ctx.payload.runId, await snapshot(options));
      } catch (err) {
        // intentional: a snapshot failure skips the audit for this run — the run itself continues.
        logger.warn("protected_set.snapshot_failed", {
          runId: ctx.payload.runId,
          reason: errorMessage(err),
        });
      }
      return;
    }

    if (ctx.point === "after_run") {
      const before = snapshots.get(ctx.payload.runId);
      snapshots.delete(ctx.payload.runId);
      if (!before) return; // before_run not recorded — not comparable, return silently (A-5).

      let after: Map<string, string | null>;
      try {
        after = await snapshot(options);
      } catch (err) {
        logger.warn("protected_set.snapshot_failed", {
          runId: ctx.payload.runId,
          reason: errorMessage(err),
        });
        return;
      }

      const mutated: string[] = [];
      for (const [target, beforeHash] of before) {
        const afterHash = after.get(target) ?? null;
        if (afterHash !== beforeHash) {
          mutated.push(target);
          logger.error("protected_set.mutated", {
            runId: ctx.payload.runId,
            sessionKey: ctx.payload.sessionKey,
            path: target,
          });
        }
      }
      if (mutated.length > 0) sendAlert(ctx.payload.runId, ctx.payload.sessionKey, mutated);
      return;
    }
  };
}
