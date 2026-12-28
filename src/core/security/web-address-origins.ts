/**
 * core/security/web-address-origins.ts
 *
 * What one conversation's record says about web addresses (spec PM-33): whether web text was read, and which addresses
 * the user, a search or a skill gave. One function folds a line of the record in, and it is used both to rebuild the
 * state from the saved record (after a restart, a resume or a compaction) and to keep it current as lines are
 * written, so the two can never disagree. Every fold only adds, so a line folded twice or out of order changes nothing — except
 * that a run's user line has to come before its answer, and it is always written first. Pure.
 *
 * **Web text was read** (`readWeb`) when the record holds: the result of a tool that carries someone else's content,
 * the result of a shell command that names an address, any other
 * result that holds an address (a file web text was saved to, read in a later conversation), or a line that reached the conversation from outside a run (a
 * scheduled run's result — an assistant line whose run has no user line). A record that could not be read whole
 * counts as read (`markUnreadable`).
 *
 * **Given addresses** (`given`) are only:
 * - the user's own words — not the compaction summary or `chat.inject`, which are stored as user lines too, nor a
 *   message the user forwarded, which someone else wrote (user decision 2026-12-25; the same address typed by the user
 *   in another message is given). Only a line known to be typed counts (`isTyped`, user decision 2026-12-25): Telegram
 *   lines written before T-2289 do not say whether they were forwarded, so an address in one is asked about even if the
 *   user typed it;
 * - the `url` field of a search result — not the summary text beside it, which the page's author writes;
 * - the body of a skill the owner approved (`skill_view`).
 *
 * Not files (user decision 2026-12-14): web text saved to a file would come back as a given address. Nor the shell's
 * output, pages, or the model's own words.
 */
import type { TranscriptEntryShape } from "../../contracts/runtime.js";
import { isRecord } from "../../contracts/parse.js";
import { COMPACTION_SEED_RUN_ID_PREFIX } from "../compaction/compaction-seed.js";
import { isForwarded } from "../sessions/forwarded-message.js";
import { INJECTED_USER_RUN_ID_PREFIX, isSkillChangeRunId } from "../sessions/recorded-line.js";
import { shellWebAddresses } from "./shell-web-addresses.js";
import { addressKeysIn } from "./web-address.js";

export type WebAddressOrigins = {
  readWeb: boolean;
  readonly given: Set<string>;
  /** Addresses seen in web text or in a user line not known to be typed — only to tell the user where one came from, so it is bounded. */
  readonly onPages: Set<string>;
  readonly userRuns: Set<string>;
};

const MAX_ON_PAGES = 20_000;
/** An address in a result: with a scheme, or a dotted name with a path after it (`site.example/a`). */
const HOLDS_ADDRESS = /https?:\/\/|(?<![\w@/.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s/]/i;

/** Channels where the user cannot forward a message, so every line of theirs is typed; their lines carry no `typed`. */
const CHANNELS_WITHOUT_FORWARDING: ReadonlySet<string> = new Set(["cli"]);

/**
 * Whether the user is known to have typed the line's text. A line of another or an unnamed channel without `typed` is
 * not known to be, and counts as not typed (T-2289). The forwarded mark wins over the field.
 */
function isTyped(entry: Extract<TranscriptEntryShape, { role: "user" }>): boolean {
  if (isForwarded(entry.text)) return false;
  return entry.typed === true || (entry.channel !== undefined && CHANNELS_WITHOUT_FORWARDING.has(entry.channel));
}

export function emptyOrigins(): WebAddressOrigins {
  return { readWeb: false, given: new Set(), onPages: new Set(), userRuns: new Set() };
}

/** Marks the record as one that could not be read whole: it may have held web text, so the next address is asked about. */
export function markUnreadable(origins: WebAddressOrigins): void {
  origins.readWeb = true;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

/** A recorded result as the value the tool returned: itself, its JSON text, or the text block an MCP result wraps it in. */
function valueOf(result: unknown): unknown {
  let value = result;
  for (let depth = 0; depth < 3; depth += 1) {
    if (Array.isArray(value) && isRecord(value[0]) && typeof value[0]["text"] === "string") value = value[0]["text"];
    else if (typeof value === "string") {
      try {
        value = JSON.parse(value) as unknown;
      } catch (error) {
        if (error instanceof SyntaxError) return undefined;
        throw error;
      }
    } else break;
  }
  return value;
}

function searchResultUrls(result: unknown): string[] {
  const value = valueOf(result);
  if (!isRecord(value) || !Array.isArray(value["results"])) return [];
  return value["results"].flatMap((hit: unknown) => (isRecord(hit) && typeof hit["url"] === "string" ? [hit["url"]] : []));
}

function addAll(to: Set<string>, from: ReadonlySet<string>): void {
  for (const key of from) to.add(key);
}

/**
 * Folds one record line in. `carriesOthersText` says whether the named tool's results hold content written by someone
 * else; a tool it does not know should count as one that does.
 */
export function foldOrigins(
  origins: WebAddressOrigins,
  entry: TranscriptEntryShape,
  carriesOthersText: (toolName: string) => boolean,
): void {
  if (entry.role === "user") {
    origins.userRuns.add(entry.runId);
    if (entry.runId.startsWith(COMPACTION_SEED_RUN_ID_PREFIX) || entry.runId.startsWith(INJECTED_USER_RUN_ID_PREFIX)) return;
    // The rest is kept with the pages' addresses, so that the window does not say the agent made them. Such a line alone
    // is not reading web text: `readWeb` stays as it is.
    if (isTyped(entry)) addAll(origins.given, addressKeysIn(entry.text, { schemeless: true }));
    else addPages(origins, entry.text, { schemeless: true });
    return;
  }
  if (entry.role === "assistant") {
    if (origins.userRuns.has(entry.runId) || isSkillChangeRunId(entry.runId)) return;
    origins.readWeb = true;
    addPages(origins, entry.text);
    return;
  }
  if (entry.toolName === "skill_view") {
    addAll(origins.given, addressKeysIn(textOf(entry.result)));
    return;
  }
  if (entry.toolName === "web_search") {
    for (const url of searchResultUrls(entry.result)) addAll(origins.given, addressKeysIn(url));
  }
  const fromWeb =
    entry.toolName === "bash"
      ? isRecord(entry.input) && typeof entry.input["command"] === "string" && shellWebAddresses(entry.input["command"]).length > 0
      : carriesOthersText(entry.toolName);
  const text = textOf(entry.result);
  // What a file holds may be web text saved earlier, so an address in it is asked about (user decision 2026-12-14).
  if (!fromWeb && !HOLDS_ADDRESS.test(text)) return;
  origins.readWeb = true;
  addPages(origins, text);
}

function addPages(origins: WebAddressOrigins, text: string, options: { readonly schemeless?: true } = {}): void {
  if (origins.onPages.size < MAX_ON_PAGES) addAll(origins.onPages, addressKeysIn(text, options));
}
