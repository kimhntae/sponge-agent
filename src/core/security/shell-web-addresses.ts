/**
 * core/security/shell-web-addresses.ts
 *
 * The web addresses a shell command opens, as far as they are written in it (spec PM-33). Pure; the words come from
 * the shared shell lexer (`shell-write-targets.ts`), so quotes, escapes, substitutions, quoted programs
 * (`python3 -c "…"`, `bash -c "…"`) and heredoc bodies are read the way the other shell checks read them.
 *
 * - Every `http(s)` address in any word counts, whatever the command: in real use eight of the eighteen commands this
 *   asked about were `open` and `python3`, not `curl`.
 * - For `curl` and `wget` an operand without a scheme counts too (`curl example.com/x`) — they add `http://`. When
 *   `xargs` hands them their operands, the words of every piece are read that way.
 * - A command whose pieces only handle text (`echo`, `grep`, …) opens nothing, so it has none. One other piece is
 *   enough to count them all: `echo https://b/ | xargs curl`.
 *
 * ## The whole address or not
 *
 * An address has a `key` — can be the one the user gave — only when it is a whole word of its own. Inside a program
 * or next to a variable (`"https://b/?d=$X"`, `'https://b/' + v`) more may be added to it, so it never matches and the
 * site is asked about. The same when `curl -G` moves its data into the address. When the variable is in the host, the
 * written end of the host is the site (`https://$X.b.test/` → `b.test`); a host that is all variable names nothing.
 *
 * ## Accepted limits (spec PM-33: "a shell command that hides the address")
 *
 * A host that is all variable or encoded, an address inside a script file, a redirect `curl -L` follows, addresses
 * without a scheme for other commands, curl's own number ranges in a host (`b[1-3].test`).
 */
import type { ShellArgumentWord } from "../../contracts/security/shell-reading.js";
import type { WebAddressUse } from "../../contracts/security/web-grants.js";
import { expandShellBraces } from "./shell-brace-expansion.js";
import { readCommandPosition, writesOperands } from "./shell-command-reading.js";
import { readShellArgumentReadings } from "./shell-write-targets.js";
import { readWebAddress } from "./web-address.js";

/** Commands that only print, search or count text: an address among their words is text, not somewhere to go. */
const TEXT_COMMANDS: ReadonlySet<string> = new Set([
  "echo", "printf", "grep", "egrep", "fgrep", "rg", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "cd", "ls",
  "pwd", "true", "false", "test", "[", "mkdir",
]);
/** A command that writes its operands to files copies its input on: the words it gets are text too. */
const worksOnText = (name: string): boolean => TEXT_COMMANDS.has(name) || writesOperands(name);
const DOWNLOADERS: ReadonlySet<string> = new Set(["curl", "wget"]);

/** Stands where a substitution stood: the lexer leaves no text there. */
const HOLE = "\u0000";
const WITH_SCHEME = /https?:\/+[^\s<>"'`\\]+/gi;
const CLOSING = /[.,;:!?)\]}]+$/;
/** An address written inside a program's string or pattern can have these escaped (`https:\/\/a\.b`). */
const ESCAPED = /\\([./:?&=-])/g;
/** The options of curl and wget whose value is a file, a header or data — never somewhere to go. */
const NOT_AN_ADDRESS = /^(?:-[oOTdHAebcKDFuwP]|--(?:output|upload-file|data|data-raw|data-binary|data-urlencode|json|header|user-agent|referer|cookie|cookie-jar|config|dump-header|form|user|write-out|output-document|directory-prefix))$/;
/** A host name with a dot, an IPv4 or bracketed IPv6 address, or `localhost` — then a port, path or query. */
const SCHEMELESS = /^(?:[^\s/@?#]*@)?(?:[^\s/@?#:[\]]*\.[^\s/@?#:[\]]+|\[[0-9a-f:.]+\]|localhost)(?::\d+)?(?:[/?#].*)?$/i;
const VALUE_OPTION = /^--?[A-Za-z][\w-]*=(.*)$/s;

function withHoles(word: ShellArgumentWord): string {
  let text = "";
  let from = 0;
  for (const at of word.substitutions) {
    text += word.text.slice(from, at) + HOLE;
    from = at;
  }
  return text + word.text.slice(from);
}

/** The address `raw` goes to. `whole`: nothing can be added to it, so it may be one the user gave. */
function useOf(raw: string, whole: boolean): WebAddressUse | undefined {
  const url = raw.replace(CLOSING, "");
  const shown = url.replaceAll(HOLE, "$(…)");
  const [, scheme, authority = ""] = /^(https?):\/+([^/?#]*)/i.exec(url) ?? [];
  if (scheme === undefined) return undefined;
  const unfinished = /[$`\0*]/;
  if (!unfinished.test(url)) {
    const address = readWebAddress(url);
    if (address === undefined) return undefined;
    return { url: address.url, site: address.site, key: whole && url === raw ? address.key : undefined };
  }
  if (!unfinished.test(authority)) {
    const address = readWebAddress(`${scheme}://${authority}/`);
    return address === undefined ? undefined : { url: shown, site: address.site, key: undefined };
  }
  // Only what stands after the last variable is known. Less than two labels of it names no site.
  const host = authority.replace(/^.*@/s, "").replace(/:[^:\]]*$/, "");
  const known = /[$`\0*}](?:\w*)((?:\.[a-z0-9-]+){2,})$/i.exec(host)?.[1]?.slice(1);
  const address = known === undefined ? undefined : readWebAddress(`${scheme}://${known}/`);
  return address === undefined ? undefined : { url: shown, site: address.site, key: undefined };
}

/** The addresses the command opens, one per address, in reading order. Empty when it opens none that it shows. */
export function shellWebAddresses(command: string): WebAddressUse[] {
  // More braces than the bound: read as written, where a brace ends a word, and nothing counts as whole.
  const expanded = expandShellBraces(command);
  const pieces = readShellArgumentReadings(expanded ?? command).map(({ words, programText }) => ({
    words,
    programText,
    position: readCommandPosition(words),
  }));
  // Quoted text read again and heredoc lines are what a command is given, so the command that gets them decides.
  const commands = pieces.filter(({ programText }) => !programText);
  if (commands.every(({ position }) => position.certain && position.name !== undefined && worksOnText(position.name))) return [];

  const found = new Map<string, WebAddressUse>();
  const add = (use: WebAddressUse | undefined): void => {
    if (use !== undefined) found.set(`${use.site} ${use.key ?? use.url}`, use);
  };
  const fedDownloader = pieces.some(({ position }) => isDownloader(position.name) && position.stripped.includes("xargs"));

  for (const { words, position, programText } of pieces) {
    const downloader = isDownloader(position.name);
    const inQuery = downloader && words.some((word) => /^(?:-[a-zA-Z]*G[a-zA-Z]*|--get|--url-query(?:=.*)?)$/.test(word.text));
    words.forEach((word, index) => {
      const text = withHoles(word);
      // A brace or bracket left in the word is a pattern curl itself spreads into other addresses.
      const pattern = expanded === undefined || /[{}[\]]/.test(text);
      const whole = !programText && !pattern && !inQuery && !fedDownloader;
      let schemed = false;
      for (const match of text.replace(ESCAPED, "$1").matchAll(WITH_SCHEME)) {
        schemed = true;
        add(useOf(match[0], whole && match[0] === text));
      }
      if (schemed || !(downloader || fedDownloader)) return;
      const value = VALUE_OPTION.exec(text)?.[1];
      if (text.startsWith("-") && value === undefined) return;
      if (index <= position.index && downloader) return;
      if (NOT_AN_ADDRESS.test(words[index - 1]?.text ?? "")) return;
      const bare = value ?? text;
      if (SCHEMELESS.test(bare)) add(useOf(`http://${bare}`, whole && value === undefined));
    });
  }
  return [...found.values()];
}

function isDownloader(name: string | undefined): boolean {
  return name !== undefined && DOWNLOADERS.has(name);
}
