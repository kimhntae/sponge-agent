/**
 * adapters/providers/gemini/api-version.ts
 *
 * Where the gemini family's REST API lives. A provider's `baseUrl` on this wire means what the SDK means by it: the
 * root without the API version (`RequestOptions.baseUrl`). The executor hands the version to the SDK and the model
 * listing, which calls REST directly because the SDK has none, appends it itself — so one configured value reaches
 * both with the same meaning.
 */

/** Default root of Google's Generative Language API, used when the provider sets no `baseUrl`. */
export const GOOGLE_API_ROOT = "https://generativelanguage.googleapis.com";

/** API version both the executor and the model listing call. */
export const GEMINI_API_VERSION = "v1beta";
