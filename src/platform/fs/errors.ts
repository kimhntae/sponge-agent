import { hasErrorCode } from "../../contracts/errors.js";

/**
 * Whether the thrown value means "nothing exists at that path" (`ENOENT`).
 *
 * Judges only by `error.code`; it does not use `instanceof Error`. In e2e (`vmForks`),
 * errors from Node's built-in `fs` are an `Error` from another realm, so `instanceof Error`
 * is false there and "not found" would be classified as "unreadable" only in that environment.
 * Non-object values (`null`, strings, etc.) do not throw and return false, so the caller
 * can rethrow the original value as-is.
 *
 * Shared by the store and config loaders that accept "not found" as normal. The check
 * is not rewritten inline in those places. The general code and message readers live in
 * `contracts/errors.ts`.
 */
export function isNotFound(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT");
}

/** The OS codes for a read that was refused rather than failed. */
const READ_REFUSED_CODES = ["EPERM", "EACCES"];

/**
 * Whether the thrown value means "this process is not allowed to read that path" — the kernel seal
 * (`EPERM`) or file permissions (`EACCES`). Judged by `error.code` only, like `isNotFound`.
 */
export function isReadRefused(error: unknown): boolean {
  return READ_REFUSED_CODES.some((code) => hasErrorCode(error, code));
}
