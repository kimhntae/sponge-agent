/**
 * Masks a secret for the setup wizard's screens (typing line and settled line alike).
 * Longer than 8 characters: the first 4 stay visible, every other character becomes `*`.
 * 8 characters or fewer: all `*`. Empty stays empty so the caller shows its own hint text.
 * Display only — the stored value is never touched.
 */
export function maskSecret(value: string): string {
  if (value.length > 8) return value.slice(0, 4) + "*".repeat(value.length - 4);
  return "*".repeat(value.length);
}
