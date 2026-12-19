/**
 * platform/config/tool-policy-config.ts
 *
 * Loads and validates the tool-policy.yaml config file.
 *
 * - ENOENT → returns { rules: [] }  (graceful degradation, fail-open)
 * - Parse/validation error → throws ToolPolicyValidationError (caught at startup)
 * - A pattern the matcher cannot read → the same error, listing file path, rule and pattern number, and reason —
 *   never the pattern text (the file can hold anything)
 */
import fs from "node:fs";
import { load as yamlLoad, YAMLException } from "js-yaml";
import { isNotFound } from "../fs/errors.js";
import { parseToolPolicyConfig, type ToolPolicyConfig } from "../../contracts/security/tool-policy-config.js";
import { toolPatternProblem } from "../../core/security/tool-name-pattern.js";

// ── Error ─────────────────────────────────────────────────────────────────────

export class ToolPolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolPolicyValidationError";
  }
}

// ── YAML error wording ────────────────────────────────────────────────────────

/**
 * Cuts a js-yaml reason at the first place it may quote the file (an alias, tag or anchor name, a limit value),
 * so only the fixed part of the wording is left.
 */
function fixedYamlReason(reason: string): string {
  return reason.replace(/\s*(?:["'(]|!<|: ).*$/s, "");
}

/**
 * A YAML syntax error as position and reason only. js-yaml's own message carries a snippet of the file, and this
 * file can hold secrets, so neither `String(err)` nor the mark's snippet is used.
 */
function describeYamlError(err: unknown): string {
  if (!(err instanceof YAMLException)) return "unreadable YAML";
  const reason = fixedYamlReason(err.reason);
  const mark = err.mark;
  if (mark === undefined || mark === null) return reason;
  return `${reason} (line ${mark.line + 1}, column ${mark.column + 1})`;
}

// ── Loader ────────────────────────────────────────────────────────────────────

const EMPTY_CONFIG: ToolPolicyConfig = { rules: [] };

/**
 * Reads and validates the tool-policy.yaml at `configPath`.
 *
 * Returns `{ rules: [] }` when the file does not exist.
 * Throws `ToolPolicyValidationError` when the file exists but is malformed,
 * fails schema validation, or holds a pattern the matcher cannot read.
 */
export function loadToolPolicyConfig(configPath: string): ToolPolicyConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf-8");
  } catch (err) {
    if (isNotFound(err)) {
      return EMPTY_CONFIG;
    }
    throw new ToolPolicyValidationError(
      `Failed to read tool-policy config at ${configPath}: ${String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = yamlLoad(raw);
  } catch (err) {
    throw new ToolPolicyValidationError(
      `Failed to parse tool-policy YAML at ${configPath}: ${describeYamlError(err)}`,
    );
  }

  const checked = parseToolPolicyConfig(parsed);
  if (!checked.ok) {
    const errors = checked.issues.map((e) => `  ${e.path}: ${e.message}`).join("\n");
    throw new ToolPolicyValidationError(
      `tool-policy.yaml schema validation failed at ${configPath}:\n${errors}`,
    );
  }

  const problems = patternProblems(checked.value);
  if (problems.length > 0) {
    throw new ToolPolicyValidationError(
      `tool-policy.yaml pattern check failed at ${configPath}:\n${problems.join("\n")}`,
    );
  }

  return checked.value;
}

/**
 * Every pattern the verdict's matcher would throw on, as `rule N, pattern M: <reason>` (1-based, file order).
 * Checked here, at the boundary, so a bad pattern stops startup instead of failing each session at verdict time.
 */
function patternProblems(config: ToolPolicyConfig): string[] {
  const problems: string[] = [];
  config.rules.forEach((rule, ruleIndex) => {
    rule.tools.forEach((pattern, patternIndex) => {
      const reason = toolPatternProblem(pattern);
      if (reason !== undefined) problems.push(`  rule ${ruleIndex + 1}, pattern ${patternIndex + 1}: ${reason}`);
    });
  });
  return problems;
}
