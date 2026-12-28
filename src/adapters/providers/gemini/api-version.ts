/**
 * adapters/providers/gemini/api-version.ts
 *
 * Where the gemini family's REST API lives. A provider's `baseUrl` on this wire means what the SDK means by it: the
 * root without the API version (`HttpOptions.baseUrl`). The executor hands both to the SDK, and the model listing,
 * which calls REST directly, joins them itself — so one configured value reaches both with the same meaning.
 */

/** Default root of Google's Generative Language API, used when the provider sets no `baseUrl`. */
export const GOOGLE_API_ROOT = "https://generativelanguage.googleapis.com";

/** API version both the executor and the model listing call. */
export const GEMINI_API_VERSION = "v1beta";

/** Whether requests to this root reach Google itself, not another server that speaks the same wire. */
export function isGoogleApiRoot(root: string): boolean {
  return root.replace(/\/+$/, "") === GOOGLE_API_ROOT;
}
