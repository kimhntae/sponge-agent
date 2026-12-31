/**
 * contracts/browser/visit-log.ts
 *
 * Where the project browser went (T-1501): one line per decision about a window's address, and one per
 * `browser_open` refused before it opened a window. One file per project in the sealed state folder
 * (`state/projects/<p>/browser-visits.jsonl`), so the agent can neither read nor change it; only the user sees it,
 * through `/browser history`.
 *
 * - **Who writes**: the browser tools only — the window records (`adapters/tools/browser/browser-windows.ts`) on
 *   every move of a window, `browser_open` on a refusal, and `browser_click` on a press in the logged-in window that
 *   went ahead (T-1859). Nothing the agent says is written as given.
 * - **What a line holds**: the time, the conversation key (empty for the user's own login window), the kind of
 *   window, whether a conversation, a scheduled run or the user drove it, the host and path (never what follows a
 *   `?` or `#` — `core/browser/visit-address.ts`), and whether it opened, was blocked with a fixed reason word, or
 *   was a press (with the element the page named and whether the user was asked).
 *   The address and the press label are the free text fields; the schema bounds their length and refuses control
 *   characters.
 * - **Reasons** are the labels the deciders already use, unchanged: the navigation guard's note kinds
 *   (`other-site`, `inner`, `new-tab-form`), the access verdict's deny reasons, and the four refusals of the
 *   approval step and the scheduled pace. A new decider label must be added here, or its line fails the check.
 * - `user-denied` is an approval window that answered no; `no-answer` is one that got no answer (the time ran out, or
 *   the window failed, T-1942). A Telegram window closed by `/stop` or replaced by a newer one answers no by itself,
 *   so it is `user-denied`; so is an unanswered window in a line older than version 3.
 *
 * `v` is the line version (`contracts/persisted-format.ts` "Line files", T-1737): every line is written with it, and a
 * line without it is version 1. A line of a higher version is skipped and counted apart from broken lines.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * 2 (T-1859): a line may record a press in the logged-in window (`outcome: "pressed"` with `press`). Widening a value
 * raises the version (`contracts/persisted-format.ts` "Widening a value"), so an older build counts these lines as a
 * newer build's, not as broken. A version 1 line fits version 2 as it is; reading only moves its `v`.
 *
 * 3 (T-1942): the reason `no-answer`. A version 2 line fits version 3 as it is, and its `user-denied` stays: whether
 * the user said no or nobody answered was not kept.
 */
export const VISIT_LOG_VERSION = 3;

/** The longest element label a press line keeps; `pressLabel` cuts to this. */
export const VISIT_PRESS_LABEL_MAX = 80;

/** How a recorded press went ahead: the user said yes in its window, or the session scope let it pass unasked. */
export const VISIT_PRESS_BY = ["asked", "session"] as const;
export type VisitPressBy = (typeof VISIT_PRESS_BY)[number];

/** The longest address a line keeps; `core/browser/visit-address.ts` cuts to this. */
export const VISIT_ADDRESS_MAX = 300;

const ISO_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$";
/** No control characters: a line is shown to the user as text and must not break the line it is on. */
const ADDRESS_PATTERN = "^[^\\u0000-\\u001f\\u007f]*$";

const literals = <T extends string>(values: readonly T[]) => Type.Union(values.map((v) => Type.Literal(v)));

/** `login`: the window the user opened with `/browser login` (no conversation). */
export const VISIT_WINDOW_KINDS = ["anonymous", "logged-in", "login"] as const;
export type VisitWindowKind = (typeof VISIT_WINDOW_KINDS)[number];

/** Who drove the window: a live conversation, a scheduled run, or the user (the login window). */
export const VISIT_RUNS = ["conversation", "scheduled", "user"] as const;
export type VisitRun = (typeof VISIT_RUNS)[number];

export const VISIT_BLOCK_REASONS = [
  // The navigation guard (a move of the window, or a new tab the page opened).
  "other-site",
  "inner",
  "new-tab-form",
  // The access verdict of `browser_open`.
  "inner-address",
  "third-party",
  "scheduled-logged-in",
  "scheduled-not-persistent",
  "no-surface",
  // The approval step and the scheduled pace of `browser_open`.
  "user-denied",
  "no-answer",
  "approval-unavailable",
  "scheduled-page-limit",
] as const;
export type VisitBlockReason = (typeof VISIT_BLOCK_REASONS)[number];

/** Why an address is refused as pointing inside the user's computer (`core/security/browser-url.ts`). */
export const VISIT_ADDRESS_REASONS = ["scheme", "credentials", "invalid", "local-name", "loopback", "private", "unresolved"] as const;
export type VisitAddressReason = (typeof VISIT_ADDRESS_REASONS)[number];

export const VisitLineSchema = Type.Object(
  {
    v: Type.Optional(Type.Literal(VISIT_LOG_VERSION)),
    at: Type.String({ pattern: ISO_PATTERN }),
    sessionKey: Type.String({ maxLength: 512, pattern: ADDRESS_PATTERN }),
    window: literals(VISIT_WINDOW_KINDS),
    run: literals(VISIT_RUNS),
    address: Type.String({ maxLength: VISIT_ADDRESS_MAX, pattern: ADDRESS_PATTERN }),
    outcome: Type.Union([Type.Literal("opened"), Type.Literal("blocked"), Type.Literal("pressed")]),
    reason: Type.Optional(literals(VISIT_BLOCK_REASONS)),
    addressReason: Type.Optional(literals(VISIT_ADDRESS_REASONS)),
    /**
     * A press in the logged-in window that went ahead (T-1859, version 2): the element kind and label as the page named
     * them (the label cut to `VISIT_PRESS_LABEL_MAX`), and how it went ahead. Present exactly on a `pressed` line.
     */
    press: Type.Optional(
      Type.Object(
        {
          kind: Type.String({ maxLength: 40, pattern: ADDRESS_PATTERN }),
          label: Type.String({ maxLength: VISIT_PRESS_LABEL_MAX, pattern: ADDRESS_PATTERN }),
          by: literals(VISIT_PRESS_BY),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type VisitLine = Static<typeof VisitLineSchema>;

/** An element label as a press line keeps it: control characters become spaces, cut to `VISIT_PRESS_LABEL_MAX`. */
export function pressLabel(label: string): string {
  // eslint-disable-next-line no-control-regex -- the point is to drop control characters
  const flat = label.replace(/[\u0000-\u001f\u007f]/g, " ");
  return flat.length > VISIT_PRESS_LABEL_MAX ? `${flat.slice(0, VISIT_PRESS_LABEL_MAX - 1)}…` : flat;
}

/**
 * True when `line` fits the stored form — checked before a line is appended, so a bad line is never written, and on
 * every line read back (a line of another version or with a field out of form is not a record).
 */
export function isVisitLine(line: unknown): line is VisitLine {
  return Value.Check(VisitLineSchema, line) && (line.outcome === "pressed") === (line.press !== undefined);
}

/** What the window records and `browser_open` know when they write a line; the store adds the time. */
export type VisitEntry = Omit<VisitLine, "v" | "at">;

/** How a window is described in its lines: set by whoever attaches it (`browser-tools` or `browser-login`). */
export type VisitSource = { readonly window: VisitWindowKind; readonly run: VisitRun };

/**
 * Writing the visit log (`platform/browser/visit-log-store.ts`). Never throws: a failure is logged by the store and
 * browsing goes on.
 */
export interface BrowserVisitLogPort {
  record(projectId: string, entry: VisitEntry): void;
}

/** Reading it, for `/browser history` — the owner command service holds only this. */
export interface BrowserVisitLogReader {
  /** The project's latest `limit` lines, newest first; empty when there are none or none can be read. */
  recent(projectId: string, limit: number): readonly VisitLine[];
}
