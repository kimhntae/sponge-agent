import type { PolicyLayer } from "../security/tool-policy.js";
import type { PathAccess } from "../security/path-access.js";
import type { PathTierRule } from "../security/path-tier.js";
import type { ParseResult } from "../parse.js";
import type { ChannelType } from "../channels/chat-type.js";

/**
 * What a tool does, as facts the security tables read (T-1516). Every field is required, so a tool defined
 * without answering each question does not compile — before this, a tool missing from a hand-written name
 * list was silently allowed (T-1505). Facts only: which axis denies what is the policy's derivation
 * (`app/security/tool-capability-tables.ts`), so a new axis reads these facts instead of editing every tool.
 */
export type ToolSecurity = {
  /** Leaves a change behind beyond this turn's own replies: files, the shell, skills, memory, the profile, a site, saved files, schedules, projects. */
  readonly mutates: boolean;
  /** What it writes is loaded into later sessions as instructions or memory (skills, distillation, the user profile). */
  readonly shapesLaterSessions: boolean;
  /** Creates, changes or lists scheduled jobs. */
  readonly schedules: boolean;
  /** Hands out records that are the owner's own: what sponge did for them (job history), the pictures and files they sent. */
  readonly readsOwnerRecords: boolean;
  /** Lists, creates or deletes the owner's projects. */
  readonly administersProjects: boolean;
  /** Talks to sites directly, outside the shell and file boundary; which site is the browser verdict's. */
  readonly opensSites: boolean;
  /**
   * Its result carries content written by someone else (a page, a search result, a response body) — as text or as a
   * picture of the page: what the model reads is someone else's either way (T-1874).
   */
  readonly ingestsExternal: boolean;
  /** Takes paths as arguments and declares them before it runs (`adapters/tools/path-declarations.ts`). */
  readonly declaresPaths: boolean;
  /**
   * The `cron_create` pre-check runs it for real and hands its result back, instead of a marker
   * (`adapters/tools/probe-registry.ts`, T-1571). True only for a tool that just reads, so running it during
   * the check leaves nothing behind: an instruction that reads a file or a page to pick its next tool would
   * otherwise pass the check falsely (T-079). This is a security boundary — answering true for a tool that
   * changes anything makes registering a schedule run that change once.
   */
  readonly probeRunsReal: boolean;
  /**
   * Sends a file of the project into the conversation (T-1863). Whoever is in the conversation receives the file, so
   * a session whose output reaches a third party must not have it.
   */
  readonly sendsFiles: boolean;
  /** Offered only to sessions on this channel; `null` offers it on every channel. */
  readonly onlyOnChannel: ChannelType | null;
};

/**
 * `I` is the input as `parseInput` hands it over once checked. A list holds `ToolDefinition` (`unknown`); a typed
 * definition fits there because `parseInput` only returns `I`.
 */
export type ToolDefinition<I = unknown> = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The tool's security facts — never advertised (see `AdvertisedToolDefinition`). */
  readonly security: ToolSecurity;
  /**
   * Checks a call's input against `inputSchema` — built from the same schema (`adapters/tools/define-tool.ts`),
   * so the advertised shape and the check cannot drift. The execution funnel (`executeToolCall`) runs it
   * before path declaration and policy: a malformed call gets the schema's reason instead of reaching a step
   * that would misread it (an unreadable path became an "outside the work boundary" refusal). Required, so
   * a tool without an input check does not compile and the funnel has no unchecked path (T-1284) — every
   * definition, test doubles included, comes from `defineTool`. The same parser hands the checked value to the
   * tool's body (`implementTool`), so the funnel's check and what the body receives are one rule (T-1548).
   * Never advertised: listings are `AdvertisedToolDefinition`.
   */
  readonly parseInput: (input: unknown) => ParseResult<I>;
  /**
   * The tool puts marks of its own into the lines it returns — in front (a line number, `path:line:`, `> `) or, for
   * a converted page, inside (bold, links, table cells) — and so reports every successful result once more without
   * them (`ToolCallHooks.onUnmarkedResult`, T-2055, T-2060). The funnel
   * hands that hook only to such a tool and logs a success that did not report. Never advertised.
   */
  readonly attachesLineMarks?: true;
};

/**
 * A tool's name and security facts — what the tool catalog (`adapters/tools/catalog.ts`) lists and the security
 * tables are derived from. A `ToolDefinition` is one.
 */
export type ToolFacts = Pick<ToolDefinition, "name" | "security">;

/**
 * A tool as a model is shown it: name, description and schema only. The input check stays with the
 * registry's own definition and is never part of a listing (`listToolsForModel`).
 */
export type AdvertisedToolDefinition = Omit<ToolDefinition, "parseInput" | "security" | "attachesLineMarks">;

/**
 * Which check refused a tool call: a tool-policy layer, the bash path gate inside the bash registry, or the
 * browser's site verdict inside the browser registry (`browser-access` — an address it never opens, or a site or
 * window a scheduled run may not open).
 */
export type ToolDenialLayer = PolicyLayer | "bash-permission" | "browser-access";

/**
 * The browser verdict's rule that a refusal names (spec PM-30): a scheduled run never opens the logged-in window,
 * whatever the user approved (`scheduled-logged-in`), and opens an anonymous window only for a site with a persistent
 * approval (`scheduled-not-persistent` — the one refusal an approval would lift, T-2162). The verdict's other refusals
 * carry no rule, so a refusal nobody named is never taken for one the user could approve.
 */
export type BrowserDenialRule = "scheduled-logged-in" | "scheduled-not-persistent";

/**
 * A refusal as the check decided it — layer and, when a more precise rule decided it, that rule. The refusal
 * sentence the model sees is separate and unchanged; this is what the cron precheck reads, so it never
 * has to parse that sentence.
 */
export type ToolDenial = { readonly layer: ToolDenialLayer; readonly rule?: PathTierRule | BrowserDenialRule };

/**
 * Per-call hooks a registry may receive. Wrapping registries pass the same object through unchanged.
 * A registry that refuses a call by itself (rather than through the tool policy) reports it with
 * `onDenied` before returning its refusal sentence, once per call.
 *
 * `onUnmarkedResult` takes the result as it would be without the marks the tool itself attached — same shape, same
 * order, nothing the returned result does not show. The injection scan reads both: a mark in the middle of a phrase
 * hid it (T-2055, T-2060). A tool defined with `attachesLineMarks` calls it once per success, with
 * the returned result itself when no mark was attached. What the model reads is the returned result only.
 *
 * `judgedPaths` is what the policy and the approval window judged for this call, links resolved. A file tool acts on
 * these paths and does not resolve its input again: a link changed in between would lead it elsewhere (T-2423). Absent
 * when the call declares no path, and when nothing judged it (a tool called directly).
 */
export type ToolCallHooks = {
  readonly judgedPaths?: readonly PathAccess[];
  readonly onDenied?: (denial: ToolDenial) => void;
  readonly onUnmarkedResult?: (result: unknown) => void;
};

/**
 * One tool: its definition and what runs it (T-1516). Tools are assembled into a registry by
 * `CompositeToolRegistry`, which owns the name → tool index — a tool never dispatches on its own name.
 * `executeProbe` follows the `ToolRegistry.executeProbe` contract below; a tool without one is not run in a
 * probe (marker result).
 */
export type Tool = {
  readonly definition: ToolDefinition;
  execute(input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
  executeProbe?(input: unknown, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown>;
};

export interface ToolRegistry {
  listTools(): Promise<ToolDefinition[]>;
  executeTool(
    name: string,
    input: unknown,
    signal: AbortSignal,
    hooks?: ToolCallHooks,
  ): Promise<unknown>;
  /**
   * Pre-check (probe) run execution — **only checks whether the call is accepted, with no side effects.**
   *
   * Optional. **Only implemented tools** run checks in a probe; unimplemented tools get a marker result
   * without running (`adapters/tools/probe-registry.ts`) — the default is no execution, so a missing
   * implementation cannot leak into execution. A tool that implements it runs the same checks as
   * `executeTool`, but must skip only the final step that causes side effects. A tool with no side
   * effect at all (`skill_view`: loads a body) returns its real result — a marker there would hide
   * what the model needs to choose its next tool, and the check would pass falsely. Likewise a probe
   * result must not tell the model to skip a later call whose refusal the check is there to observe
   * (`skill_view` leaves out its approval line here — T-291).
   */
  executeProbe?(
    name: string,
    input: unknown,
    signal: AbortSignal,
    hooks?: ToolCallHooks,
  ): Promise<unknown>;
}
