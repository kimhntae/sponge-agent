/**
 * contracts/security/web-grants.ts
 *
 * Opening a web address after web text was read (spec PM-33): the shape of a recorded approval, its file, and what
 * `web_fetch`, the shell and the schedule tools ask before they open one.
 *
 * - A **web approval** covers a site (one host), or a whole domain when the user picked it — the same shape as a
 *   browser approval but a list of its own: neither ever allows the other (user decision 2026-12-14).
 * - The persistent ones are in `web-grants.json` in the project's state folder, not in `project.json`: a build
 *   without this feature keeps a `project.json` that has an unknown field read-only, so after a rollback it could
 *   record or revoke no approval at all; a file it does not know it simply never opens.
 */
import { Type, type Static } from "@sinclair/typebox";
import { persistedFormat } from "../persisted-format.js";

/** One recorded web approval. With `domain: true`, `site` is a registrable domain and covers every host under it. */
export type WebSiteGrant = { readonly site: string; readonly domain: boolean };

/** The grants a verdict reads for one session: its own session grants and its project's persistent ones. */
export type WebGrantView = { readonly session: readonly WebSiteGrant[]; readonly persistent: readonly WebSiteGrant[] };

export const WEB_GRANTS_VERSION = 1;

export const WebGrantEntrySchema = Type.Object(
  {
    site: Type.String({ minLength: 1 }),
    domain: Type.Boolean(),
    grantedAt: Type.String({ minLength: 1 }),
    /** The channel the answer came from (`ChannelType`), kept as text: it is only a record. */
    via: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type WebGrantEntry = Static<typeof WebGrantEntrySchema>;

export const WebGrantFileSchema = Type.Object(
  { version: Type.Literal(WEB_GRANTS_VERSION), grants: Type.Array(WebGrantEntrySchema) },
  { additionalProperties: false },
);
export type WebGrantFile = Static<typeof WebGrantFileSchema>;

/** How the store reads the file — the newer-file rule included (`contracts/persisted-format.ts`). */
export const webGrantFileFormat = persistedFormat(WebGrantFileSchema);

/**
 * Where an address the user never gave came from, for the window: `page` — it was in text read from the web;
 * `redirect` — the site being opened sent the request there; `agent` — neither, so the agent made it.
 */
export const WEB_ADDRESS_ORIGINS = ["page", "agent", "redirect"] as const;
export type WebAddressOrigin = (typeof WEB_ADDRESS_ORIGINS)[number];

/** An address about to be opened, as read from a tool call (`core/security/web-address.ts`). */
export type WebAddressUse = {
  /** The address written out, for the window. */
  readonly url: string;
  /** The host it goes to — what an approval names. */
  readonly site: string;
  /**
   * The identity two addresses are compared by, or undefined when the text does not say the whole address (a shell
   * variable in it, a piece of a program): such an address is never the one the user gave.
   */
  readonly key: string | undefined;
};

export type WebAddressRequest = {
  readonly toolName: string;
  readonly uses: readonly WebAddressUse[];
  /** Shell only — the whole command, shown in the window. */
  readonly command?: string;
  /** The site being opened sent the request here. */
  readonly redirected?: true;
  /** The address is in the instruction of a schedule being saved: an approval lets every run of it open the address. */
  readonly forSchedule?: true;
};

/**
 * `denied` — the user said no to this site now; `denied-before` — earlier in the same run, so nothing was asked;
 * `unanswered` — the window closed without an answer; `unavailable` — there is no way to ask.
 */
export type WebAddressRefusal = "denied" | "denied-before" | "unanswered" | "unavailable";

export type WebAddressOutcome =
  /** `unsaved`: the user picked a persistent approval that could not be written, so it covers this call only. */
  | { readonly ok: true; readonly unsaved?: true }
  | { readonly ok: false; readonly reason: WebAddressRefusal; readonly site: string };

/** Asks whether the addresses of one tool call may be opened. Bound to the session by the tool registration. */
export type AuthorizeWebAddresses = (request: WebAddressRequest) => Promise<WebAddressOutcome>;
