/**
 * contracts/browser/site-experience.ts
 *
 * What the project browser remembers about each site (T-1473): when it was last visited, which kind of window
 * read it without a block, and the last block it met. One file per project in the state folder, next to the
 * approvals (`project.json`), so the agent can neither read nor write it.
 *
 * The browser tools write it — never the agent (a decision of the browser design: the memory is the tool's). That is why no field holds free text: a host, a window kind, a fixed block signal name and times.
 * Text a page or the model wrote has nowhere to go, so the summary shown at session start cannot carry a hidden
 * instruction, and a scheduled run that writes it changes no instruction file (spec PM-25).
 *
 * `version` is part of the format so a later change can read old files instead of discarding them.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { persistedFormat } from "../persisted-format.js";
import type { BrowserWindowKind } from "../security/browser-grants.js";

export const SITE_EXPERIENCE_VERSION = 1;

/** A host as the navigation guard hands it on: letters, digits, dots, hyphens; an IP literal may add `:[]`. */
const HOST_PATTERN = "^[A-Za-z0-9.:\\[\\]-]{1,253}$";
/** A block signal name from the fixed list of `adapters/tools/web/block-detect.ts` (e.g. `recaptcha`). */
const SIGNAL_PATTERN = "^[a-z0-9-]{1,40}$";
/** An ISO time as `Date.toISOString` writes it. */
const ISO_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$";

const WindowKindSchema = Type.Union([Type.Literal("anonymous"), Type.Literal("logged-in")]);
const IsoTime = Type.String({ pattern: ISO_PATTERN });

export const SiteRecordSchema = Type.Object(
  {
    site: Type.String({ pattern: HOST_PATTERN }),
    lastVisit: IsoTime,
    /** The last time a page of this site read without a block signal, per window kind. */
    worked: Type.Optional(
      Type.Object({ anonymous: Type.Optional(IsoTime), "logged-in": Type.Optional(IsoTime) }, { additionalProperties: false }),
    ),
    lastBlock: Type.Optional(
      Type.Object(
        { at: IsoTime, window: WindowKindSchema, signal: Type.String({ pattern: SIGNAL_PATTERN }) },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type SiteRecord = Static<typeof SiteRecordSchema>;

export const SiteExperienceFileSchema = Type.Object(
  {
    version: Type.Literal(SITE_EXPERIENCE_VERSION),
    sites: Type.Array(SiteRecordSchema),
  },
  { additionalProperties: false },
);
export type SiteExperienceFile = Static<typeof SiteExperienceFileSchema>;

export const EMPTY_SITE_EXPERIENCE: SiteExperienceFile = { version: SITE_EXPERIENCE_VERSION, sites: [] };

/** Returns `undefined` on a schema mismatch instead of throwing; the store logs it and treats the file as empty. */
export function parseSiteExperienceFile(raw: unknown): SiteExperienceFile | undefined {
  return Value.Check(SiteExperienceFileSchema, raw) ? raw : undefined;
}

/** True when `signal` fits the stored form — a block signal name, never page text. */
export function isBlockSignalName(signal: string): boolean {
  return new RegExp(SIGNAL_PATTERN).test(signal);
}

/** True when `site` fits the stored host form. */
export function isSiteHost(site: string): boolean {
  return new RegExp(HOST_PATTERN).test(site);
}

/** One page read by a browser tool: which site, through which kind of window, and whether a block showed. */
export type SiteVisit = {
  readonly site: string;
  readonly window: BrowserWindowKind;
  readonly outcome: { readonly kind: "worked" } | { readonly kind: "blocked"; readonly signal: string };
};

export type SiteExperienceRecordResult =
  | { ok: true }
  | { ok: false; reason: "no-project" | "unreadable" | "invalid" | "io"; detail?: string };

/**
 * The site memory as the browser tools and the context assembly see it (`platform/browser/site-experience-store.ts`
 * implements it). Kept here so adapters and app do not import the platform store.
 */
export interface SiteExperiencePort {
  /** Records one page read. Never throws: a failure is the result, and browsing goes on. */
  record(projectId: string, visit: SiteVisit): SiteExperienceRecordResult;
  /** The project's records; empty when there is no file or it cannot be read. */
  read(projectId: string): SiteExperienceFile;
}

/** How the store reads the file — the newer-file rule included (`contracts/persisted-format.ts`). */
export const siteExperienceFileFormat = persistedFormat(SiteExperienceFileSchema);
