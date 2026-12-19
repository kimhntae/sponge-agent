/**
 * contracts/errors.ts
 *
 * Reads a thrown value (`unknown`) without casting at the call site: its Node error `code` and the text
 * to show for it. No IO, so every layer — `core` included — uses these instead of casting the caught value
 * to an errno or `Error` type inline. Such a cast throws on `null` and yields `undefined` for non-`Error`
 * values; these functions never throw.
 *
 * "Nothing exists at that path" (`isNotFound`) is an fs meaning and stays in `platform/fs/errors.ts`.
 */

/**
 * Whether the thrown value carries this Node error `code` (`EEXIST`, `EACCES`, ...). Only the `code` field
 * counts, never `instanceof Error`: in e2e (`vmForks`) errors from Node's built-in modules are an `Error`
 * from another realm, so `instanceof Error` is false there, and the code must still be recognized.
 */
export function hasErrorCode(error: unknown, code: string): boolean {
  return errorCode(error) === code;
}

/**
 * The thrown value's Node error `code` when it is a string (an empty string is returned as is), otherwise
 * `undefined`. Same rule as `hasErrorCode`: only the `code` field counts, so an error from another realm is
 * still read. "Is this any fs error at all" is `errorCode(error) !== undefined`.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * The text to show or log for a thrown value: an `Error`'s `message`, anything else through `String`.
 *
 * This is the one shared copy; callers do not rewrite the expression inline. Unlike the `code` readers it does
 * use `instanceof Error`, so an `Error` from another realm is shown as `String(error)` ("Error: ...") — that is
 * the behavior every former copy had, kept byte for byte.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
