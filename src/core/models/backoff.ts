/**
 * Pure cooldown calculation functions for model auth profiles.
 *
 * Failure backoff (non-billing):
 *   attempt 1 → 1 min
 *   attempt 2 → 5 min
 *   attempt 3 → 25 min
 *   attempt 4+ → 60 min (cap)
 *
 * Billing failure backoff:
 *   Fixed at billingCooldownMs (default 5 hours).
 */

const MINUTE_MS = 60_000;

export const DEFAULT_BILLING_COOLDOWN_MS = 5 * 60 * MINUTE_MS; // 5 hours
export const MAX_COOLDOWN_MS = 60 * MINUTE_MS; // 1 hour

/**
 * Calculate the cooldown duration for a given error count.
 *
 * @param errorCount  Number of consecutive failures (≥ 1).
 * @param isBilling   Whether the failure was due to billing.
 * @param billingCooldownMs  Override for billing cooldown (default 5h).
 */
export function calculateCooldownMs(
  errorCount: number,
  isBilling: boolean,
  billingCooldownMs = DEFAULT_BILLING_COOLDOWN_MS,
): number {
  if (isBilling) return billingCooldownMs;
  const backoff = Math.pow(5, errorCount - 1) * MINUTE_MS;
  return Math.min(backoff, MAX_COOLDOWN_MS);
}

/**
 * Returns true if the profile is currently in cooldown.
 */
export function isInCooldown(cooldownUntil: number | undefined, now: number): boolean {
  if (cooldownUntil === undefined) return false;
  return now < cooldownUntil;
}

