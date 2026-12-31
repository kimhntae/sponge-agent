/**
 * core/projects/base-prompt.ts
 *
 * Base prompt: shared directive at the front of every session's system prompt. Pure functions, no IO.
 *
 * ## Sentences live in the file, values live here
 *
 * The source text is the single file `prompts/base-prompt.md` at the repo root, not a code constant,
 * so editing it touches no code. This module splits that file into sections (`parseBasePrompt`) and
 * fills placeholders with assembly-time values.
 * File reading is in `platform/prompts/loader.ts`, with the other prompt files. The other prompts are one body
 * each (`core/text/prompt-template.ts`); this one keeps its own parser because it is split into sections.
 *
 * Tests keep the text and the enforcement in step (`test/platform/projects/base-prompt-loader.test.ts`).
 * They check that all file-contract names appear in the workspace paragraph · the cap is a placeholder ·
 * and the assembled output has no unfilled placeholders.
 *
 * ## Where it goes: the prompt cache decides
 *
 * - The body (`renderBasePrompt`) is the first part of stable (`StableParts.runtimePrompt`). Its inputs are
 *   only the project and `reach`, so it is identical on every channel. Taking no channel, session, or
 *   time argument is the contract.
 * - The conversation line (`renderConversationLine`) differs per session, so it is placed in the
 *   variable part (`session-executor`).
 * - The language line (`renderLanguageLine`) is not in the body: it closes the variable part, after the
 *   conversation line (`composeSessionSystemContext`). In the body, right after the identity, it was far from the
 *   user's turn, and a model that declined straight from its tool list answered a Korean request in English;
 *   at the end it held the configured language more often (T-1905, 2026-12-06 measurement). The API providers
 *   send the language again after each tool step's results (`AssembledContext.afterToolResults`, T-2035), except to
 *   an OpenAI- or Anthropic-compatible server (T-2045, T-2051). That line is worded on its own
 *   (`renderAfterToolsLanguageLine`): a small model answered the sentence when it came after the results (T-2061).
 *
 * - The today line (`renderTodayLine`) sits right before the language line, in conversations only. It changes every
 *   day, so in the body each new day would miss the whole cache.
 * - The model line (`renderModelLine`) sits right before the today line, in every session. A failover gives each
 *   attempt its own model, so it too belongs to the variable part (T-2402).
 *
 * ## Sessions whose output reaches a third party
 *
 * The whole workspace section is dropped. Its paths contain the OS user name, and such a session
 * has no write ability, so its write rules would be useless (the same reason `STRUCTURE.md` goes only
 * to the owner session). An unregistered project also has no project line.
 *
 * ## Usage section: only when a guide TOC exists
 *
 * The usage section (fixed sentences) is added only when a guide TOC (the `<sponge_guide>` block from
 * `guide-toc.ts`) directly follows it. Without a TOC, a "see the list below" line would point at nothing.
 * A session gets it under the same conditions as the workspace section (a registered project, output
 * reaching only the owner). Third-party sessions get neither the TOC path nor permission to read it
 * (`sandbox-resolver.ts`'s `guideDir`). The TOC is a string the entry point builds once at startup,
 * so it does not break the cache contract.
 *
 * The rule to read the guide before declining a request is not in the usage section but one sentence after the
 * owner's conversation line (`conversationOwnerGuide`), added under the same condition (`offersGuide`). Inside the
 * usage section, wording changes did not make models read before declining; at the end of the prompt they did
 * (T-1901, 2026-12-06).
 *
 * ## Shared zone section: same sessions as the workspace
 *
 * The shared zone section names the zone and this project's own shared folder. A session gets it under
 * the same conditions as the workspace section, and not when the project has no shared folder (a name
 * reserved in the zone). The `<shared_projects>` block (`shared-projects.ts`) follows it when another
 * project shares something; unlike the guide TOC, the section stands without the block, because its
 * sentences are about this project's own folder too. The block is read at assembly, not fixed at startup:
 * it changes when a project first shares something or is deleted, and the cache prefix changes with it.
 *
 * ## Cap
 *
 * `BASE_PROMPT_MAX_CHARS` is **the number the test uses to catch the sentence file quietly growing**.
 * At run time it neither truncates nor blocks. Raising it means editing this number, so the change is
 * visible. The guide TOC block and the shared projects block are not counted: they grow with the number of
 * docs and projects, not with the sentences. The headings and fixed sentences of both sections are counted.
 * Raised to 4500 for the attitude line that keeps tool names out of replies (T-1948): measured in that place
 * with its example, so moving it to fit was not an option.
 * The attitude lines on looking at what the page or tool offers and on stating only checked facts (T-2069) did not
 * raise it: the identity and workspace sentences were tightened to make room.
 * Raised to 4650 for the attitude line that puts what was asked for in the final reply (T-2012): Sonnet's text before
 * a tool call never reached the user (10/10 lost, 0/10 with the line). The line is kept as measured; tightening other
 * measured sentences instead would have changed their behaviour unmeasured.
 */
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { ChannelOwnerCommand, RemoteChannelType } from "../../contracts/channels/descriptor.js";
import { isLocalChannelType } from "../../contracts/channels/local-channel.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { OutputReach, SessionTrust } from "../../contracts/projects/context.js";
import { STRUCTURE_MAX_ROWS_PER_TABLE } from "./file-contracts.js";
import { RESPONSE_LANGUAGE } from "./response-language.js";
import { trustCapabilities } from "../security/trust-capabilities.js";
import { localClockParts } from "../time/local-clock.js";

/** Upper bound on owner-session prompt chars, excluding the guide TOC and shared projects blocks. A test locks it. */
export const BASE_PROMPT_MAX_CHARS = 4650;

/** The base prompt split into sections. Bodies match the file text verbatim, trimmed at both ends. */
export interface BasePromptTemplate {
  readonly identity: string;
  /** The preferred-language line (the default reply language): one line, closing every session's per-session part. */
  readonly language: string;
  /** The same preference as repeated after each tool step's results: one line. */
  readonly languageAfterTools: string;
  /** The project line: one line, included only for a registered project. */
  readonly projectLine: string;
  readonly workspace: string;
  /** The shared zone section; included in the same sessions as the workspace. */
  readonly shared: string;
  /** The usage section's heading and fixed sentences; included only when a guide TOC exists. */
  readonly guide: string;
  readonly attitude: string;
  readonly conversation: {
    readonly owner: string;
    /** One sentence after the owner line, only where the usage section is included (`offersGuide`). */
    readonly ownerGuide: string;
    readonly scheduled: string;
    readonly thirdParty: string;
    /** One sentence after the owner or third-party line, only in a channel that cannot show a table. */
    readonly noTables: string;
  };
  /** The local date and weekday: one line, in conversations only (`renderTodayLine`). */
  readonly today: string;
  /** The model this attempt calls: one line, in every session (`renderModelLine`). */
  readonly model: string;
}

export type BasePromptParseResult =
  | { ok: true; value: BasePromptTemplate }
  | { ok: false; reason: string };

type Placeholder =
  | "responseLanguage"
  | "project"
  | "projectDir"
  | "structureMaxRows"
  | "sharedDir"
  | "projectSharedDir"
  | "channel"
  | "ownerCommands"
  | "date"
  | "weekday"
  | "model";

interface SectionSpec {
  /** Placeholders this section may use; others have no value at assembly and remain in the output. */
  readonly placeholders: readonly Placeholder[];
  readonly singleLine?: boolean;
}

/**
 * The sections, in no particular order. A key here is also the name written in the file's section
 * marker (`<!-- section: identity -->`) — one spelling, so the file and the code cannot name the same
 * section differently.
 */
const SECTIONS = {
  identity: { placeholders: [] },
  language: { placeholders: ["responseLanguage"], singleLine: true },
  languageAfterTools: { placeholders: ["responseLanguage"], singleLine: true },
  projectLine: { placeholders: ["project"], singleLine: true },
  workspace: { placeholders: ["project", "projectDir", "structureMaxRows"] },
  shared: { placeholders: ["sharedDir", "projectSharedDir"] },
  guide: { placeholders: [] },
  attitude: { placeholders: [] },
  conversationOwner: { placeholders: ["channel", "ownerCommands"], singleLine: true },
  conversationOwnerGuide: { placeholders: [], singleLine: true },
  conversationScheduled: { placeholders: [], singleLine: true },
  conversationThirdParty: { placeholders: ["channel"], singleLine: true },
  conversationNoTables: { placeholders: ["channel"], singleLine: true },
  today: { placeholders: ["date", "weekday"], singleLine: true },
  model: { placeholders: ["model"], singleLine: true },
} as const satisfies Record<string, SectionSpec>;

type SectionKey = keyof typeof SECTIONS;

const SECTION_KEYS = Object.keys(SECTIONS) as readonly SectionKey[];
const SECTION_MARKER_RE = /^<!--\s*section:\s*(.+?)\s*-->\s*$/;
const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;
/**
 * A tool-name placeholder (`core/tools/tool-name-placeholder.ts`). No section fills it: it passes through the
 * assembly and the session executor fills it with the naming of the attempt's provider. Only the well-formed
 * shape passes — a broken one would reach the model as written.
 */
const TOOL_PLACEHOLDER_NAME_RE = /^tool:[a-z][a-z0-9_]*$/;

/**
 * Splits the file body into sections. Never throws: every defect is returned as `ok: false`.
 *
 * Errors: a required section is missing · an empty body · an unknown section name · a repeated section · a
 * placeholder the section cannot fill · a malformed tool placeholder · a newline in a section that must be one
 * line. The placeholder checks keep the assembled result free of any placeholder but well-formed tool ones,
 * which the session executor fills per attempt, whatever the file contains.
 */
export function parseBasePrompt(text: string): BasePromptParseResult {
  const bodies = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = SECTION_MARKER_RE.exec(line);
    if (!marker) {
      // Text before the first marker is a human-readable preamble, so it is dropped.
      current?.push(line);
      continue;
    }
    const name = marker[1] ?? "";
    if (bodies.has(name)) return { ok: false, reason: `section appears twice: ${name}` };
    current = [];
    bodies.set(name, current);
  }

  const known = new Set<string>(SECTION_KEYS);
  for (const name of bodies.keys()) {
    if (!known.has(name)) return { ok: false, reason: `unknown section: ${name}` };
  }

  const resolved = new Map<SectionKey, string>();
  for (const key of SECTION_KEYS) {
    const spec: SectionSpec = SECTIONS[key];
    const lines = bodies.get(key);
    if (!lines) return { ok: false, reason: `section missing: ${key}` };
    const body = lines.join("\n").trim();
    if (!body) return { ok: false, reason: `section body is empty: ${key}` };
    if (spec.singleLine && body.includes("\n")) {
      return { ok: false, reason: `section must be a single line: ${key}` };
    }
    for (const match of body.matchAll(PLACEHOLDER_RE)) {
      const placeholder = match[1] ?? "";
      if (placeholder.startsWith("tool:")) {
        if (TOOL_PLACEHOLDER_NAME_RE.test(placeholder)) continue;
        return { ok: false, reason: `malformed tool placeholder in section "${key}": {{${placeholder}}}` };
      }
      if (!spec.placeholders.some((allowed) => allowed === placeholder)) {
        return { ok: false, reason: `placeholder that section "${key}" cannot fill: {{${placeholder}}}` };
      }
    }
    resolved.set(key, body);
  }

  const body = (key: SectionKey): string => resolved.get(key) ?? "";
  return {
    ok: true,
    value: {
      identity: body("identity"),
      language: body("language"),
      languageAfterTools: body("languageAfterTools"),
      projectLine: body("projectLine"),
      workspace: body("workspace"),
      shared: body("shared"),
      guide: body("guide"),
      attitude: body("attitude"),
      conversation: {
        owner: body("conversationOwner"),
        ownerGuide: body("conversationOwnerGuide"),
        scheduled: body("conversationScheduled"),
        thirdParty: body("conversationThirdParty"),
        noTables: body("conversationNoTables"),
      },
      today: body("today"),
      model: body("model"),
    },
  };
}

/** Inserts values verbatim: a replacer function keeps `$&` and `$1` inside a value from being expanded. */
function fill(body: string, values: Partial<Record<Placeholder, string>>): string {
  const byName = new Map<string, string>(Object.entries(values));
  return body.replace(PLACEHOLDER_RE, (whole, name: string) => byName.get(name) ?? whole);
}

/**
 * Whether `renderBasePrompt` includes the usage section (and the guide TOC): a registered project, output that
 * reaches only the owner, and a non-empty TOC. The conversation line asks the same question before adding the
 * owner's guide sentence (`renderConversationLine`), so the sentence never points at a guide the prompt lacks.
 */
export function offersGuide(params: {
  project?: { name: string; dir: string } | undefined;
  reach: OutputReach;
  guideToc?: string | undefined;
}): boolean {
  return params.project !== undefined && params.reach === "owner-only" && Boolean(params.guideToc);
}

/**
 * The body placed first in stable. Same `project`, `reach`, `shared`, and `guideToc` always give the same string.
 *
 * - Owner-only session with a registered project: identity · project line · workspace ·
 *   (shared zone section + projects block) · (usage section + TOC) · attitude
 * - Third-party sessions: none of the workspace, shared zone, and usage sections.
 *   `shared` is ignored there even if passed.
 * - No `project` (unregistered project): identity · attitude only.
 *
 * The body takes no locale: the language line is placed per session (`renderLanguageLine`), so the body is the
 * same string in every display language.
 *
 * If `guideToc` is missing or empty, the usage section appears in no session.
 * If `shared` is missing, the shared zone section appears in no session.
 */
export function renderBasePrompt(
  template: BasePromptTemplate,
  params: {
    project?: { name: string; dir: string } | undefined;
    reach: OutputReach;
    /**
     * The shared zone and this project's shared folder, plus the `<shared_projects>` block (empty or
     * missing when no other project shares anything — the section then stands alone).
     */
    shared?: { dir: string; projectDir: string; projectsBlock?: string | undefined } | undefined;
    /** The guide TOC block must stay the same string for the whole process (see header). */
    guideToc?: string | undefined;
  },
): string {
  const { project } = params;
  if (!project) return [template.identity, template.attitude].join("\n\n");
  const values = {
    project: project.name,
    projectDir: project.dir,
    structureMaxRows: String(STRUCTURE_MAX_ROWS_PER_TABLE),
  };
  const ownerOnly = params.reach === "owner-only";
  const withGuide = offersGuide({ project, reach: params.reach, guideToc: params.guideToc });
  const { shared } = params;
  const sharedSection = shared
    ? [
        fill(template.shared, { sharedDir: shared.dir, projectSharedDir: shared.projectDir }),
        ...(shared.projectsBlock ? [shared.projectsBlock] : []),
      ].join("\n")
    : undefined;
  return [
    template.identity,
    fill(template.projectLine, values),
    ...(ownerOnly ? [fill(template.workspace, values)] : []),
    ...(ownerOnly && sharedSection ? [sharedSection] : []),
    ...(withGuide ? [`${template.guide}\n${params.guideToc ?? ""}`] : []),
    template.attitude,
  ].join("\n\n");
}

/**
 * The preferred-language line: the user's display language, the default of the replies.
 *
 * It goes in **every** session, as the last line of the per-session part (`composeSessionSystemContext`). It states
 * the user's preferred language and no rule about when to keep or leave it: the reply follows a language the user
 * asked for, or writes in, before this default (measured 2026-10-15 — conditions added to the line made the model
 * refuse explicit requests). The default still matters most where the user has written nothing, such as a scheduled
 * run, which would otherwise take its language from the English instructions.
 */
export function renderLanguageLine(template: BasePromptTemplate, locale: Locale): string {
  return fill(template.language, { responseLanguage: RESPONSE_LANGUAGE[locale] });
}

/**
 * The preferred language as repeated after each tool step's results (T-2035): the same value as
 * `renderLanguageLine` in the wording of the `languageAfterTools` section, a note that does not read as something
 * to answer (T-2061).
 */
export function renderAfterToolsLanguageLine(template: BasePromptTemplate, locale: Locale): string {
  return fill(template.languageAfterTools, { responseLanguage: RESPONSE_LANGUAGE[locale] });
}

/** An instant and the zone to read it in. Core reads no clock, so the caller gives both. */
export interface LocalMoment {
  readonly atMs: number;
  readonly timeZone: string;
}

/**
 * The today line: the local date and weekday at the moment the attempt starts (T-2019).
 *
 * Without it the only dates a conversation showed were the headings of the daily-log excerpt, and on a day's first
 * message that excerpt holds yesterday only: the model wrote yesterday's date as today's (API haiku 10/10, measured
 * 2026-12-14). The clock time is left out: it would be stale by the end of a long turn, and nothing asked for it.
 */
export function renderTodayLine(template: BasePromptTemplate, at: LocalMoment): string {
  const { year, month, day, weekday } = localClockParts(at.atMs, at.timeZone);
  return fill(template.today, { date: `${year}-${month}-${day}`, weekday });
}

/**
 * The model line: the id of the model this attempt calls, exactly as the `/model` list and the status line show it
 * (T-2402). Without it a model asked what it is made a name up: haiku answered "Claude 3.5 Sonnet". The id is not
 * turned into a readable name: that needs a table to keep up with new models, and the user would see two names.
 */
export function renderModelLine(template: BasePromptTemplate, model: string): string {
  return fill(template.model, { model });
}

/** Name of the local route on the conversation line. */
export const LOCAL_CONVERSATION_LABEL = "CLI";

/**
 * The channel name written on the conversation line. A remote channel's name comes from its descriptor
 * (`labelOf`), so a new channel registers a descriptor instead of editing this layer (principle 5).
 * With no channel value it reads as the local route (`isLocalChannelType`), the session executor's rule too.
 */
export function conversationChannelLabel(
  channelType: ChannelType | undefined,
  labelOf: (channelType: RemoteChannelType) => string,
): string {
  if (isLocalChannelType(channelType)) return LOCAL_CONVERSATION_LABEL;
  return labelOf(channelType);
}

/**
 * Whether the conversation's channel shows a Markdown table as one. The local route does (the CLI draws it); a
 * remote channel's answer comes from its descriptor (`drawsTablesOf`), so a new channel edits nothing here.
 */
export function conversationDrawsTables(
  channelType: ChannelType | undefined,
  drawsTablesOf: (channelType: RemoteChannelType) => boolean,
): boolean {
  return isLocalChannelType(channelType) || drawsTablesOf(channelType);
}

/**
 * The language the base prompt (`prompts/base-prompt.md`) is written in. Copy that the code places into it — the
 * owner commands' meanings (T-1443) — is read in this language, whatever language the owner's screens use, so the
 * line stays one language.
 */
export const BASE_PROMPT_LOCALE: Locale = "en";

/** One channel's owner commands as the conversation line names them: the channel's line name and its commands. */
export interface ChannelOwnerCommands {
  readonly label: string;
  readonly commands: readonly ChannelOwnerCommand[];
}

/**
 * Every channel's owner commands, for the owner's conversation line (T-1403): the local route under its line name
 * (`LOCAL_CONVERSATION_LABEL`) with the CLI's built-in list, then each remote channel under its descriptor's
 * `conversationLabel`. Both lists are the ones the channels' own command handling reads, so the line never names a
 * command that does not work where it says; each carries the channel's own meaning for it (T-1443). Built once by
 * the assembly; the same for every session.
 */
export function ownerCommandsByChannel(
  local: readonly ChannelOwnerCommand[],
  remotes: readonly { readonly conversationLabel: string; readonly ownerCommands: readonly ChannelOwnerCommand[] }[],
): readonly ChannelOwnerCommands[] {
  return [
    { label: LOCAL_CONVERSATION_LABEL, commands: local },
    ...remotes.map((remote) => ({ label: remote.conversationLabel, commands: remote.ownerCommands })),
  ];
}

/**
 * The owner's commands as the line writes them — `Telegram: /a [form] (meaning), /b (meaning); CLI: /c (meaning)` — with
 * this conversation's channel first, so the commands that work here are read first; the others keep their order.
 * The meaning goes in parentheses because it may hold commas of its own, which would blur the `, ` between commands.
 */
function formatOwnerCommands(byChannel: readonly ChannelOwnerCommands[], channelLabel: string): string {
  const ordered = [
    ...byChannel.filter((entry) => entry.label === channelLabel),
    ...byChannel.filter((entry) => entry.label !== channelLabel),
  ];
  return ordered
    .map((entry) => `${entry.label}: ${entry.commands.map(formatOwnerCommand).join(", ")}`)
    .join("; ");
}

/** One command: its name, the argument form when it takes one (T-2104), and its meaning. */
function formatOwnerCommand(command: ChannelOwnerCommand): string {
  const form = command.args === undefined ? "" : ` ${command.args}`;
  return `/${command.name}${form} (${command.description})`;
}

/**
 * The conversation line for the variable part: who the session talks with, and in what way.
 *
 * The decision order is the contract: ① output reaches a third party → third-party line ② a deferred
 * instruction (the `unattended` trust column) → scheduled-run line (names no channel) ③ anything else → owner 1:1 line.
 * `channelLabel` arrives resolved (`conversationChannelLabel`); `ownerCommands` is every channel's list
 * (`ownerCommandsByChannel`). Only the owner 1:1 line names the commands.
 *
 * Lines ① and ③ take the no-tables sentence in a channel that cannot show a table. It depends on the channel, so it
 * belongs here and not in the body. The scheduled line never takes it: it names no channel.
 */
export function renderConversationLine(
  template: BasePromptTemplate,
  params: {
    channelLabel: string;
    /** Whether the channel shows a table (`conversationDrawsTables`). Required: a forgotten value must not pass silently. */
    drawsTables: boolean;
    /** Every channel's owner commands (`ownerCommandsByChannel`). Only the owner 1:1 line uses them. */
    ownerCommands: readonly ChannelOwnerCommands[];
    trust: SessionTrust;
    /**
     * Whether this session's prompt includes the usage section (`offersGuide` at assembly). Only the owner line
     * takes the guide sentence, and only then — elsewhere it would point at a guide the prompt does not have.
     */
    guideOffered?: boolean;
  },
): string {
  const values = { channel: params.channelLabel };
  const noTables = params.drawsTables ? [] : [fill(template.conversation.noTables, values)];
  if (params.trust.reach === "third-party") return [fill(template.conversation.thirdParty, values), ...noTables].join(" ");
  if (trustCapabilities(params.trust.trust).unattended) return template.conversation.scheduled;
  const owner = fill(template.conversation.owner, { ...values, ownerCommands: formatOwnerCommands(params.ownerCommands, params.channelLabel) });
  // The rule to read the guide before declining lives here, at the end of the prompt, not in the usage section:
  // there models declined from their tool list without reading (T-1901 measurement).
  return [owner, ...noTables, ...(params.guideOffered === true ? [template.conversation.ownerGuide] : [])].join(" ");
}
