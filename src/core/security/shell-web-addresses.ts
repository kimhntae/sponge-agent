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
 *   enough to count them all: `echo https://b/ | xargs curl`. That holds for a search pattern too: what `grep -o`
 *   prints can be the address, and where the output goes is not always written (T-2192).
 * - A plain assignment between such pieces (`f=a.txt; grep 'https://b/' $f`, seen in real use — T-2192) runs nothing
 *   and does not change that. Which assignments are plain is kept narrow (`isPlainAssignment`).
 * - A redirect to `/dev/tcp/host/port` or `/dev/udp/host/port` counts whatever the command: bash opens no file there,
 *   it connects to the host itself (`echo x > /dev/tcp/b/80`, T-2214). So it is read before the text rule above. One
 *   written inside quoted text or a heredoc line is connected only by whoever runs that text, so the text rule holds
 *   for it: `bash -c '… > /dev/tcp/b/80'` counts, a search for the same words does not. The window shows it as
 *   written, and it is never the address the user gave: what is sent is not in it.
 * - The text rule holds only for a command the lexer read for certain (`mayMisreadShellText`, T-2284). After a comment
 *   or an unclosed quote what looks like the text of `echo` can be the next command (`echo hi # it's`, then a line with
 *   a redirect), so everything counts. Such a command is also read line by line: a comment ends with its line, while
 *   the whole reading may have lost the lines after it (`# ${`). `grep 'https://b/' f # note` is asked about for this.
 *   And once more with what the lexer keeps closed laid open (`openHiddenText`, T-2286): `echo ${x:-$(curl b)}` runs it.
 * - What is found only in such text may be asked about though the user gave it: whether more is added to it is not known.
 * - bash takes the host of a `/dev/tcp` path as it is written, a URL does not: `trusted.com#.b` would be read as
 *   `trusted.com` and `a^b` as nothing. A host with other characters than a name or an IP address has, or one that is
 *   no address, is its own site as written.
 *
 * ## The whole address or not
 *
 * An address has a `key` — can be the one the user gave — only when it is a whole word of its own. Inside a program
 * or next to a variable (`"https://b/?d=$X"`, `'https://b/' + v`) more may be added to it, so it never matches and the
 * site is asked about. The same when `curl -G` moves its data into the address. When the variable is in the host, the
 * written end of the host is the site (`https://$X.b.test/` → `b.test`); a host that is all variable names nothing.
 *
 * ## Accepted limits (spec PM-33)
 *
 * This check is an aid: it asks about an address written as it is. What it identifies is set by spec PM-33 — an
 * `http(s)` address whole in a word, one given to `curl` or `wget`, a redirect to `/dev/tcp` or `/dev/udp`. A shape
 * outside that is closed here with one line, not read (user decision 2026-12-25, T-2296; the rule is criterion 3 of
 * "What the string reading covers" in `shell-command-reading.ts`). A shape already asked about stays asked about.
 * Pinned in `test/app/security/shell-command-limits.test.ts`.
 *   - A connection opened without writing an address: other network programs (`nc`, `ssh`, `curl telnet://`), a socket
 *     in a program, an address without a scheme for a command other than `curl` and `wget`. Reading those needs a list
 *     of network commands that never ends (T-2214).
 *   - An address inside a script file (`sh fetch.sh`).
 *   - An address put together from variables or an encoding: a host that is all variable or encoded, a scheme in a
 *     variable, curl's own number ranges in a host (`b[1-3].test`), a `/dev/tcp` path a variable holds or completes
 *     (`f=/dev/tcp/b/80; … > $f`, `> /dev/$d/b/80`).
 *   - An address a program adds a value to, when the same address stands whole later in the command
 *     (`python3 -c "get('https://b/x' + v)"; curl https://b/x`): the two count as one, the whole one, so nothing is
 *     asked when the user gave it (T-2290). Alone, or after the whole one, it is asked about.
 *   - An address hidden by shell syntax: a `/dev/tcp` path that escapes spell (`$'\x2fdev/tcp/b/80'`).
 *   - Another site that a redirect leads to after an approved address was opened (`curl -L`).
 *
 * Asked about though nothing connects: `/dev/tcp/b/80` as the text of a here-string (the lexer marks it like a
 * redirect), an address in a comment, and one in text given to a command that is not a text command (`git commit -m`).
 */
import type { ShellArgumentWord } from "../../contracts/security/shell-reading.js";
import type { WebAddressUse } from "../../contracts/security/web-grants.js";
import { expandShellBraces } from "./shell-brace-expansion.js";
import { readCommandPosition, writesOperands } from "./shell-command-reading.js";
import { mayMisreadShellText, readShellArgumentReadings } from "./shell-write-targets.js";
import { readWebAddress } from "./web-address.js";

/** Commands that only print, search or count text: an address among their words is text, not somewhere to go. */
const TEXT_COMMANDS: ReadonlySet<string> = new Set([
  "echo", "printf", "grep", "egrep", "fgrep", "rg", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "cd", "ls",
  "pwd", "true", "false", "test", "[", "mkdir",
]);
/** A command that writes its operands to files copies its input on: the words it gets are text too. */
const worksOnText = (name: string): boolean => TEXT_COMMANDS.has(name) || writesOperands(name);
/**
 * `name=value` that neither opens anything nor helps a later command to. Refused, so that the command is read as before:
 * - a name with a capital: `PATH` and `BASH_ENV` change what `grep` runs;
 * - a value with `:` or `$`: the shell lives on, so `u=https://b/x` or `u=$_` is what the next command's `curl $u` opens;
 * - a value under `/dev`: bash itself connects when it redirects to `/dev/tcp/host/port`;
 * - a value that starts with `-` or holds a space: unquoted, it becomes options (`rg $f` with `--pre=curl`);
 * - an empty value or one with brackets: the lexer cuts an array there (`u=(…)`).
 */
const PLAIN_ASSIGNMENT = /^[a-z_][a-z0-9_]*=(?!-|\/dev(?:\/|$))[^\s:$`(){}]+$/;
const isPlainAssignment = (words: readonly ShellArgumentWord[]): boolean =>
  words.length > 0 &&
  words.every((word) => word.redirectOperand !== true && word.substitutions.length === 0 && PLAIN_ASSIGNMENT.test(word.text));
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
/**
 * What bash connects to when it is a redirect's target. A `$` stays in front when the word was quoted as `$'…'`; a
 * file really named `$/dev/…` is no loss.
 */
const CONNECTION = /^\$?(\/dev\/(?:tcp|udp)\/([^/]+)\/.+)$/s;
/** A host name or an IP address by its characters. `%` only before the zone of an IPv6 address: a URL decodes it. */
const HOST_CHARACTERS = /^(?:[A-Za-z0-9._:-]*|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*%[A-Za-z0-9._-]*)$/;
/** A variable or a substitution in a host: what it stands for is not written. */
const VARIABLE = /\$(?:\{[^}]*\}|\w+)|\0/g;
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

/** The host a redirect's target connects to, or undefined when it is a file or a variable hides the host. */
function connectionOf(word: ShellArgumentWord): WebAddressUse | undefined {
  if (word.redirectOperand !== true) return undefined;
  const [, target, host] = CONNECTION.exec(withHoles(word)) ?? [];
  if (target === undefined || host === undefined) return undefined;
  const shown = target.replaceAll(HOLE, "$(…)");
  const asWritten: WebAddressUse = { url: shown, site: host.replaceAll(HOLE, "$(…)"), key: undefined };
  const written = host.replace(VARIABLE, "");
  if (!HOST_CHARACTERS.test(written)) return asWritten;
  // An address with colons is IPv6: a URL wants it in brackets and without its zone.
  const inUrl = host.includes(":") ? `[${host.replace(/%.*$/s, "")}]` : host;
  const use = useOf(`http://${inUrl}/`, false);
  if (use !== undefined) return { url: shown, site: use.site, key: undefined };
  return written === host ? asWritten : undefined;
}

/** The connections written in `words`, also in a quoted program without spaces (`bash -c 'cat</dev/tcp/b/80'`). */
function connectionsInProgram(words: readonly ShellArgumentWord[]): Array<WebAddressUse | undefined> {
  // The lexer reads a word again only when it has whitespace in it.
  const unread = words.filter(({ text }) => /[<>]/.test(text) && !/\s/.test(text));
  const inside = unread.flatMap(({ text }) => readShellArgumentReadings(text).flatMap((piece) => piece.words));
  return [...words, ...inside].map(connectionOf);
}

/** The addresses the command opens, one per address, in reading order. Empty when it opens none that it shows. */
export function shellWebAddresses(command: string): WebAddressUse[] {
  if (!mayMisreadShellText(command)) return addressesRead(command, true);
  const found = addressesRead(command, false);
  // An address the whole reading shows keeps what it says there: a line alone may cut the word it stands in.
  const shown = new Set(found.map(({ url }) => url));
  const opened = openHiddenText(command);
  const again = opened === command ? [command] : [command, opened];
  const lines = again.flatMap((text) => (text.includes("\n") ? text.split("\n") : []));
  for (const use of [...again.slice(1), ...lines].flatMap((text) => addressesRead(text, false))) {
    // `https://b/x${q}` opened up reads as `https://b/x`: the whole reading already shows it with its variable.
    if (shown.has(use.url) || [...shown].some((url) => url.startsWith(`${use.url}\${`))) continue;
    shown.add(use.url);
    found.push(use);
  }
  return found;
}

/**
 * `command` with the text the lexer keeps closed laid open: a `${` is taken away, so what runs in it (`${x:-$(curl b)}`)
 * is read as words, and so is the layer of backslashes the shell drops in backticks. No shell reads this text; it only
 * adds addresses.
 */
function openHiddenText(command: string): string {
  const inside = command.replaceAll("${", " ");
  return command.includes("`") ? inside.replace(/\\([\\`$"])/g, "$1") : inside;
}

/** The addresses in one reading of `command`; with `textOpensNothing`, none in a command that only handles text. */
function addressesRead(command: string, textOpensNothing: boolean): WebAddressUse[] {
  // More braces than the bound: read as written, where a brace ends a word, and nothing counts as whole.
  const expanded = expandShellBraces(command);
  const pieces = readShellArgumentReadings(expanded ?? command).map(({ words, programText }) => ({
    words,
    programText,
    position: readCommandPosition(words),
  }));
  // Quoted text read again and heredoc lines are what a command is given, so the command that gets them decides.
  const commands = pieces.filter(({ programText }) => !programText);
  const opensNothing = commands.every(
    ({ words, position }) =>
      isPlainAssignment(words) || (position.certain && position.name !== undefined && worksOnText(position.name)),
  );

  const found = new Map<string, WebAddressUse>();
  const add = (use: WebAddressUse | undefined): void => {
    if (use !== undefined) found.set(`${use.site} ${use.key ?? use.url}`, use);
  };
  for (const { words } of commands) words.map(connectionOf).forEach(add);
  if (textOpensNothing && opensNothing) return [...found.values()];

  const fedDownloader = pieces.some(({ position }) => isDownloader(position.name) && position.stripped.includes("xargs"));

  for (const { words, position, programText } of pieces) {
    connectionsInProgram(words).forEach(add);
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
