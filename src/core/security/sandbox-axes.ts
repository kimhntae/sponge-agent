/**
 * core/security/sandbox-axes.ts
 *
 * Asks the compiler whether **every** axis of `SandboxSpec` has been consumed.
 *
 * ## Why the body is empty
 *
 * This function does nothing at runtime. The check is finished at the **type level**:
 *
 * ```ts
 * // (illustrative: only some of the axes are destructured here)
 * const { writePaths, denyWritePaths, denyReadPaths, ...rest } = spec;
 * assertAllAxesConsumed(rest);   // add an axis and rest is non-empty, so it fails to compile
 * ```
 *
 * ## Why it is needed
 *
 * Adding a required field is not enough — code still compiles even if a consumer does **not read** it.
 * In fact, `sandbox-claude-settings.ts` only mapped `denyReadPaths`, and `normalize.ts` built
 * a new object that **silently dropped unknown axes**. When adding an axis, if one of the consumers
 * misses it, no type error, runtime error, or test failure occurs —
 * only that consumer ends up with a different boundary.
 *
 * It is the same family as the `const unreachable: never` idiom in `path-boundary.ts`.
 */
export function assertAllAxesConsumed(_rest: Record<string, never>): void {
  // Intentionally empty — see the JSDoc above.
}
