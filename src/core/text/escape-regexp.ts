/**
 * core/text/escape-regexp.ts
 *
 * Escapes regex metacharacters so a name can sit inside a `RegExp` as literal text (a `.` in a file
 * name is not read as any character). Pure function; the one copy for every regex built from names.
 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
