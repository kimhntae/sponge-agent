/**
 * core/security/shell-command-reading.ts
 *
 * What one piece of a shell command **runs and does** — the vocabulary and the one function that reads it. Pure,
 * no IO.
 *
 * The shared lexer (`shell-write-targets.ts`) cuts a command into pieces and words; it does not say which word
 * is the command or what that command does. Each check used to decide that on its own — six lists of command
 * names and four lists of wrapper words — so one command got different answers: `shred` was a removal for the
 * bash gate and nothing for the critical-path guard, `nice mv` moved for the skeleton guard and was invisible to
 * the critical-path guard (T-1583 table, `test/app/security/shell-command-readings.test.ts`). User decision
 * 2026-11-26 (T-1584): the **facts** are read here once — which word is the command, what it does, what was
 * stripped to find it, how sure the reading is — and each check keeps its own decision about what to refuse,
 * ask or let through. Rejected: sharing only the name lists (each check would keep its own walk and drift
 * again) and one verdict function for all (refusal rules and the gate's asynchronous approval change for
 * different reasons).
 *
 * ## The vocabulary
 *
 * `SHELL_COMMANDS` gives each known command its effect; `SHELL_WRAPPERS` the words that run the rest of the piece
 * as a command; `SHELL_RESERVED_WORDS` the shell keywords a command may follow. A check that looks at only part of
 * the vocabulary declares that part from these tables (`commandsWithEffect`), never as a list of its own.
 * Adding a name here changes every check built from it, so the derived lists are pinned by a test
 * (`test/core/security/shell-command-reading.test.ts`): a new entry must be a reviewed change of those checks.
 *
 * ## The reading
 *
 * `readCommandPosition` takes the words of one piece, as the caller's lexer reading gives them. The reading is
 * the caller's on purpose: the checks read pieces differently (the critical-path guard reads heredoc bodies and
 * comments as commands, the path list keeps redirect operands — T-584), and that choice is theirs. Unknown and
 * unsure are part of the result (`effect: "unknown"`, `certain: false`); which side is safe is the check's call —
 * a guard that refuses reads them broadly, a guess that lets something through reads them narrowly.
 *
 * A redirect may stand anywhere in a command (`> f env tee g` is `env tee g > f`), so a word the lexer marks as opened by
 * the shell (`redirectOperand`) is never the command nor a wrapper's operand (T-2327). It is skipped here, once, for
 * every check. Rejected: each check guarding itself (the next one forgets), and dropping those words in the argument
 * reading (the path list needs them in place, `cat < /x`).
 *
 * Windows shells are not read; a reader for another shell grammar would give the same result shape.
 *
 * ## What the string reading covers
 *
 * The string checks (this vocabulary, the shared lexer, the write targets, the file-change sign and the cron
 * pre-check's guess of the shell folder) are a guess in front of the kernel boundary, which is what keeps the
 * guarantees (spec PM-04, PM-06, PM-12). The shell is an open language, so the guess has no natural end: each shape
 * it could not read used to become a follow-up row and a user decision (T-1735 — 28 rows in three days, six
 * generations). User decision 2026-11-28: a new command shape is added to the string reading only when one of
 * these holds —
 *   1. it came from real use: a session record, a symptom report or a TC run (not from reading or reviewing code);
 *   2. it is a regression: something that used to be refused now passes (the judgement table
 *      `test/app/security/shell-command-readings.test.ts` is the evidence);
 *   3. a protection with nothing but the string reading behind it misses the shape written directly in the command.
 *      Which protections those are is the protection ledger's answer, not this header's: the rows with a
 *      `stringOnly` exception in `core/security/protection-ledger.ts` (T-1743), held to the code by its test.
 *      For the row `web-address-after-web-text` this holds only inside what spec PM-33 says a shell command is asked
 *      about (user decision 2026-12-25, T-2296). That check is an aid that asks about addresses written as they are:
 *      a connection needs no written address, so reading more shapes does not widen what is kept. A shape outside
 *      that range is one line in the limits of `shell-web-addresses.ts`. The other rows are as before.
 * Any other shape is closed as an accepted limit: one line in the list below (the shape, the verdict that misses
 * it, what backs it) and a pinned case in `test/app/security/shell-command-limits.test.ts`. It gets no TODO row
 * and no user question. Rejected: freezing the tables and fixing only regressions (a wrong approval prompt for a
 * shape seen in real use would stay), and deciding each shape on its own (the same judgement scattered over rows,
 * with no end).
 *
 * ## Accepted limits
 *
 * Shapes the string checks do not read, shared by every check built on this reading. A check's own limits and
 * over-rejections stay in its header (`critical-removal.ts`, the glob rule of `mayBeWritingOption` below, "What is
 * not read" in `shell-write-targets.ts`). "Kernel" means the kernel boundary of the sandbox; "write guess" means
 * the bash gate's read/write guess (`guessBashMode`), which asks for approval on a write.
 *   - **L1** Programs run by an interpreter (`python3 -c '…'`, `python3 - <<EOF`, `bash -c '…'`, `env -S '…'`,
 *     `flock f -c '…'`): the critical-path guard and the protected-set check do not see the paths inside. Backed
 *     by the kernel; the write guess calls them writes.
 *   - **L2** Relative paths after `cd` (`cd ~ && rm -rf Documents`): the policy context does not carry the shell's
 *     current folder, so the critical-path guard misses them. Backed by the kernel.
 *   - **L3** Targets built from variables or command substitution (`T=~/x; rm -rf $T`, `rm -rf $(echo ~/x)`):
 *     only `~`, `$HOME`, `${HOME}` and absolute literals resolve. Backed by the kernel.
 *     The default written inside a `${…}` is the same limit, with whitespace in it or not (`rm ${x:-/a}`,
 *     `rm -rf ${x:-~/x b}`; also `${x-…}` and `${x:+…}`): it reads as one word that names no path, so the bash gate
 *     lets it pass without asking, as it does `$T` (T-2303; user decision 2026-12-29, T-2326). Rejected: reading the
 *     default (it would ask about a path the command does not use when `x` has a value), and reading it only for the
 *     protections below (one word read differently by each check).
 *     Some protections have only the string reading (`stringOnly` in the protection ledger), so the kernel does not
 *     back this shape there. These miss a default that they refuse when it is written directly:
 *       - `shell-proc-write` on Linux (`> ${x:-/proc/self/…}`). Only the verdict was checked; whether the write takes
 *         effect in the Linux kernel sandbox was not measured.
 *       - `third-party-outside` (`cat ${x:-/outside/f}`). On macOS the narrowed read refused it; Linux was not measured.
 *       - `disk-device-write-opened` (`> ${x:-/dev/disk9}`, `tee ${x:-/dev/disk9}`).
 *       - `repo-doc-content` (`> ${x:-CLAUDE.md}`).
 *       - `writable-area-command` (`chmod ${x:-777} a`, `rm ${x:--rf} a`).
 *       - `download-and-run` (`curl … | ${x:-sh}`) and `format-or-shutdown` (`${x:-mkfs} /a`).
 *   - **L4** Paths `xargs` receives on standard input (`echo ~/x | xargs rm -rf`): only the words written after
 *     `xargs <command>` are read. Backed by the kernel.
 *   - **L5** A word that starts with a glob (`find . *`), which the shell may expand to a dash file name such as
 *     `-delete` (T-1716): the write guess reads it as a read and the change sign sees no change. Backed by the
 *     kernel.
 *   - **L6** Braces and globs in a target word (`echo x > {sponge.config.json,y}`, T-1708): the lexer ends a word
 *     at a brace and does not expand it, so the protected-set check misses the file and the folder guess keeps
 *     the word as written. Only the critical-path guard (T-1717), the removal and literal path lists (T-1724) and
 *     the skeleton guard expand braces. Backed by the kernel (it denies writes to the whole `config/`
 *     folder).
 *   - **L7** Commands outside the vocabulary (`perl -i`, `rsync a b`): no change sign and no write target. The
 *     write guess calls them writes; backed by the kernel.
 *   - **L8** Long options shortened to a prefix (`curl --out f` for `--output`): only exact names are read (user
 *     decision 2026-11-28, T-1726/T-1727). No change sign and no write target; the write guess calls them writes;
 *     backed by the kernel.
 *   - **L9** A skeleton name inside a brace alternative of a command whose brace expansions pass
 *     `MAX_BRACE_EXPANSIONS` (`rm -rf {a,b}…{x,memory}`, T-1740): the skeleton guard reads such a command as written
 *     only and does not see the name. Backed by the after-command check (`core/projects/skeleton-restore.ts`,
 *     T-1741), which puts the entry back; the guard refuses nothing for passing the bound (user decision
 *     2026-11-29).
 *   - **L10** A pattern operand that starts with `/` in commands without a `programOperand` entry (`sed -n '/a/,/b/p'
 *     f`, `grep '/api/' f`, T-1909): the path list reads it as an absolute path, so the bash gate asks for a path that
 *     names nothing (a write for `sed`, a read for `grep`). An over-ask, not a miss: refusing it changes nothing on
 *     disk. `awk`'s program is not read as a path (`readProgramOperand`).
 *
 * The skeleton guard's misses are put back after the command (T-1741), so a shape it does not read is closed as a
 * limit like the others; what keeps the skeleton is that check, not this reading.
 */

// The result shapes live in contracts so the policy context can carry a reading (T-1585).
import type {
  ShellCommandReading,
  ShellEffect,
  ShellReadWord,
} from "../../contracts/security/shell-reading.js";

type CommandEntry = {
  readonly effect: ShellEffect;
  /** Its write goes through a link to the file it points at (`shred` overwrites the target before removing). */
  readonly followsLink?: true;
  /**
   * Every operand but its flags is a file it writes (`tee a b` writes `a` and `b`). Unlike `cp` or `install`, whose
   * last operand alone is written, what it writes is known exactly, so readers take its operands as write targets
   * instead of guessing (`OPERAND_WRITING_COMMANDS`).
   */
  readonly writesOperands?: true;
  /**
   * An option that makes it write a file, and the effect it then has: `sed -i` edits in place (`overwrite`),
   * `curl -o f` writes its output to `f` (`write`). The pattern is tested on each operand word, and on each
   * whitespace-separated token of a word that holds shell text (`FLAG_WRITING_COMMANDS` in `shell-mutation.ts`).
   */
  readonly writingFlag?: {
    readonly pattern: RegExp;
    readonly effect: ShellEffect;
    /** With the flag given, the command's file operands are the files written (`sed -i`). See `OperandFiles`. */
    readonly operandFiles?: OperandFiles;
  };
  /**
   * The options whose value is the file written (T-1678, T-1697): `curl -o f`, `wget -O f` write `f`. Short option
   * letters and long names without dashes. Each one is a write sign on its own: it matches `writingFlag.pattern`, or
   * the command's own effect already changes files (`wget`) — pinned by a test. Options that write a file their text
   * does not name (`curl -O`, `--output-dir`) and flags whose value is not a file (`sed -i.bak`) are left out. Read
   * by `readFlagWrittenFiles`.
   */
  readonly fileValues?: OptionNames;
  /**
   * The other short option letters that take a value (T-1726, user decision 2026-11-28): `wget -P dir`, `curl -H h`.
   * In a short-option cluster such a letter takes the rest of the word as its value (`-P/tmp/data`, `-HAccept:abc`),
   * so a file letter inside that value is not an option. Copied from each command's manual (its short options that
   * take an argument), without the file letters of `fileValues`. A letter missing here is read as a flag — the reading
   * then goes on past it, the wider side. Read by `readFlagWrittenFiles`.
   */
  readonly valueLetters?: string;
  /**
   * Options that make it write, keyed by name without leading dashes, in lower case (T-299): `find -delete`
   * deletes, `-exec` runs a command whose effect is not known.
   */
  readonly writingOptions?: ReadonlyMap<string, ShellEffect>;
  /**
   * The first operand is the program the command runs, not a file it opens (`awk '/a/,/b/' f` — T-1909), unless an
   * option names a program file. See `ProgramOperand`; read by `readProgramOperand`.
   */
  readonly programOperand?: ProgramOperand;
};

/** Short option letters and long option names without dashes. */
type OptionNames = { readonly short: string; readonly long: readonly string[] };

/**
 * How to find the program text a command takes as its first operand (T-1909): `awk '/^## a/,/^## b/' f` runs the
 * program `/^## a/,/^## b/` over `f`. Every option the command takes is listed, so a word the table does not know
 * ends the reading with no program — whether it takes the next word is not known, and the word then stays what the
 * path list read before (a path), the side that asks.
 */
type ProgramOperand = {
  /** Options whose value is a program file (`-f`, `--file`): given one, no operand is program text. */
  readonly programFile: OptionNames;
  /** Other options that take a value (`-F :`, `-v x=1`, `--assign=x=1`). */
  readonly values: OptionNames;
  /** Options that take none. */
  readonly plain: OptionNames;
};

/**
 * How to tell the file operands of a command that edits them in place (T-1698): `sed -i s/a/b/ f` overwrites `f`,
 * not the script `s/a/b/`. Every option the command takes is listed, so a word the table does not know ends the
 * reading with no files — whether it takes the next word is not known, and a guess stays narrow. Read by
 * `readOperandWrittenFiles`.
 */
type OperandFiles = {
  /** Options whose value is the script (`-e`, `-f`, `--expression`, `--file`): given one, every operand is a file. */
  readonly script: OptionNames;
  /** Other options that take a value (`-l 80`, `--line-length=80`). */
  readonly values: OptionNames;
  /** Options that take none (`-n`, `--quiet`). */
  readonly plain: OptionNames;
  /**
   * The short letter of the writing flag. GNU reads the rest of its word as a backup suffix (`-i.bak`, `-ie`); BSD
   * takes a separate suffix word, which the empty word or a word starting with `.` right after a bare flag is read
   * as (`sed -i '' s/a/b/ f`, `sed -i .bak …`) — neither is a script GNU could mean.
   */
  readonly flagLetter: string;
};

const FIND_WRITING_OPTIONS: ReadonlyMap<string, ShellEffect> = new Map<string, ShellEffect>([
  ["delete", "delete"],
  ["exec", "unknown"],
  ["execdir", "unknown"],
  ["ok", "unknown"],
  ["okdir", "unknown"],
  ["fprint", "write"],
  ["fprint0", "write"],
  ["fprintf", "write"],
  ["fls", "write"],
]);

/** Known commands and their effect. Matched by basename (`/bin/rm` is `rm`). */
export const SHELL_COMMANDS: ReadonlyMap<string, CommandEntry> = new Map<string, CommandEntry>([
  ["rm", { effect: "delete" }],
  ["rmdir", { effect: "delete" }],
  ["unlink", { effect: "delete" }],
  ["shred", { effect: "delete", followsLink: true }],
  ["trash", { effect: "delete" }],
  ["mv", { effect: "move" }],
  ["truncate", { effect: "overwrite" }],
  ["dd", { effect: "overwrite" }],
  ["cp", { effect: "write" }],
  ["install", { effect: "write" }],
  ["tee", { effect: "write", writesOperands: true }],
  // T-1705: `-i` in a short-option cluster, or the long name `--in-place` (also `--in-place=SUFFIX`) and the unique
  // prefixes GNU getopt accepts for it (`--i`, `--in`, … `--in-plac` — no other sed long option starts with `i`).
  [
    "sed",
    {
      effect: "read",
      writingFlag: {
        pattern: /^(?:-[a-zA-Z]*i|--i(?:n(?:-(?:p(?:l(?:a(?:ce?)?)?)?)?)?)?(?:=|$))/,
        effect: "overwrite",
        // T-1698: GNU and BSD sed options. `-l` takes a value in GNU only; read that way, a BSD `-l` swallows a word
        // and gives fewer files, the narrow side.
        operandFiles: {
          script: { short: "ef", long: ["expression", "file"] },
          values: { short: "l", long: ["line-length"] },
          plain: {
            short: "nrEsuz",
            long: [
              "quiet",
              "silent",
              "regexp-extended",
              "separate",
              "unbuffered",
              "null-data",
              "zero-terminated",
              "posix",
              "debug",
              "sandbox",
              "follow-symlinks",
            ],
          },
          flagLetter: "i",
        },
      },
    },
  ],
  // T-1909: awk's first operand is its program, which the path list must not read as a path (`awk '/a/,/b/' f` read
  // `/a/,/b/` as an outside path and asked for a write). Its effect stays `unknown`, the effect a name outside the
  // vocabulary gets, so no other check changes: `print > "f"` and `system()` write, and the write guess keeps calling
  // it a write. The options are the POSIX ones (`-F`, `-v`, `-f`), which BSD awk, gawk and mawk all take; any other
  // option ends the reading with no program.
  [
    "awk",
    {
      effect: "unknown",
      programOperand: {
        programFile: { short: "f", long: ["file"] },
        values: { short: "Fv", long: ["field-separator", "assign"] },
        plain: { short: "", long: [] },
      },
    },
  ],
  // T-1622: curl writes a file through its output options — `-o`/`--output` and `-O`/`--remote-name`/
  // `--remote-name-all` (with `--output-dir` naming where). T-1676 added the other options that write a file:
  // `-D`/`--dump-header`, `-c`/`--cookie-jar`, `--etag-save`, `--libcurl`, `--hsts`, `--alt-svc`,
  // `--trace`/`--trace-ascii`, `--stderr` and `--ssl-sessions`. A long name must end there (`=` or the word's end),
  // so `--trace-time` and `--trace-ids`, which write nothing, do not count. A short-option cluster with `o`, `O`,
  // `D` or `c` counts (`-sSLo f`, `-ofile`, `-sSD h`), and so does an attached value that holds one (`-XPOST`,
  // `-XDELETE`): over-matching, the side the mutation sign takes on purpose. Its own effect stays `unknown`, not
  // `read`: a config file (`-K`) can bring in any of those options without the command text naming them.
  [
    "curl",
    {
      effect: "unknown",
      writingFlag: {
        pattern:
          /^(?:-[A-Za-z0-9#:]*[oODc]|--(?:output|output-dir|remote-name|remote-name-all|dump-header|cookie-jar|etag-save|libcurl|hsts|alt-svc|trace|trace-ascii|stderr|ssl-sessions)(?:=|$))/,
        effect: "write",
      },
      fileValues: {
        short: "oDc",
        long: [
          "output",
          "dump-header",
          "cookie-jar",
          "etag-save",
          "libcurl",
          "hsts",
          "alt-svc",
          "trace",
          "trace-ascii",
          "stderr",
          "ssl-sessions",
        ],
      },
      // curl 8 `--help all`: the short options shown with an argument, `-o`, `-D`, `-c` left out (file letters).
      valueLetters: "AbCdEeFHhKmPQrTtUuwXxYyz",
    },
  ],
  // T-1676: wget saves what it fetches to a file by default, so its name alone is a write (`-O f` names where).
  // Forms that save nothing (`--spider`, `-O -`) are read as writes too: the over-matching side. T-1697: the value of
  // `-O` / `--output-document` is the file written, and so are the logs (`-o` / `--output-file`, `-a` /
  // `--append-output`) and the cookie file `--save-cookies` writes (T-1722). T-1727 added the log of rejected URLs
  // (`--rejected-log`) and the WARC archive (`--warc-file`, written as the value with `.warc.gz` added — the same
  // folder). Long names are read only as written in full: the unique prefixes GNU getopt accepts (`--output-doc`) are
  // a known limit, pinned by a test (user decision 2026-11-28); the kernel write allowlist still bounds the write.
  // It has no `writingFlag`: the name is already the write sign, and a flag would turn `wget "$URL"` into an unsure
  // effect and add wget to the flag-writing list.
  [
    "wget",
    {
      effect: "write",
      fileValues: {
        short: "Ooa",
        long: ["output-document", "output-file", "append-output", "save-cookies", "rejected-log", "warc-file"],
      },
      // GNU wget manual: the short options that take an argument, `-O`, `-o`, `-a` left out (file letters).
      valueLetters: "eiBtTwQPlARDIXU",
    },
  ],
  ["find", { effect: "read", writingOptions: FIND_WRITING_OPTIONS }],
  ["ls", { effect: "read" }],
  ["cat", { effect: "read" }],
  ["grep", { effect: "read" }],
  ["head", { effect: "read" }],
  ["tail", { effect: "read" }],
  ["wc", { effect: "read" }],
  ["echo", { effect: "read" }],
  // T-2275: prints where a link points. None of its options (BSD `-f`, `-n`; GNU `-e`, `-m`, `-z` …) writes a file.
  ["readlink", { effect: "read" }],
]);

type WrapperEntry = {
  /** Options that take the next word as their value (`nice -n 5`, `sudo -u bob`). */
  readonly valueOptions: ReadonlySet<string>;
  /** Runs the command with raised privileges. */
  readonly elevates?: true;
  /** Appends words read from standard input to the command (`xargs`): its operands are not all in the text. */
  readonly readsInput?: true;
  /**
   * Operands it takes before the command (`timeout 5 rm`, `flock /tmp/lock rm`): that many words that are not
   * options are skipped after it, so the duration or lock file is never read as the command (T-1659).
   */
  readonly leadingOperands?: number;
  /**
   * The shape a leading operand must have to be skipped, for a wrapper whose operand may be left out (`chrt`'s
   * priority is optional since util-linux 2.42 — T-1663). A word of another shape is the command: skipping it by
   * count would read `chrt -o rm ~/Documents` as running `~/Documents`. Without a shape, any word that is not an
   * option is skipped.
   */
  readonly leadingOperandShape?: RegExp;
};

/** Words that run the rest of the piece as a command. Matched by basename. */
export const SHELL_WRAPPERS: ReadonlyMap<string, WrapperEntry> = new Map<string, WrapperEntry>([
  ["sudo", { valueOptions: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"]), elevates: true }],
  ["doas", { valueOptions: new Set(["-u", "-C"]), elevates: true }],
  // `-S` (`--split-string`) is not a value option: its value is the command env splits and runs, so the next
  // word is the command position. Read as an unknown option, the reading is unsure (T-1658).
  ["env", { valueOptions: new Set(["-u", "-C"]) }],
  ["command", { valueOptions: new Set() }],
  ["builtin", { valueOptions: new Set() }],
  ["exec", { valueOptions: new Set(["-a"]) }],
  ["nohup", { valueOptions: new Set() }],
  ["nice", { valueOptions: new Set(["-n"]) }],
  ["time", { valueOptions: new Set(["-f", "-o"]) }],
  [
    "xargs",
    { valueOptions: new Set(["-I", "-n", "-d", "-L", "-P", "-s", "-E", "-a"]), readsInput: true },
  ],
  // T-1659: wrappers from Linux (coreutils, util-linux) and macOS. Only options that take the next word as a value
  // are listed; options without a value (`setsid -f`, `arch -arm64`) and values written attached (`stdbuf -o0`)
  // are read as unknown options, so the reading turns unsure. `flock -c` runs its value through a shell, like
  // `env -S`, so it is not a value option either.
  ["timeout", { valueOptions: new Set(["-s", "--signal", "-k", "--kill-after"]), leadingOperands: 1 }],
  ["setsid", { valueOptions: new Set() }],
  ["stdbuf", { valueOptions: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]) }],
  ["ionice", { valueOptions: new Set(["-c", "--class", "-n", "--classdata"]) }],
  [
    "flock",
    { valueOptions: new Set(["-w", "--wait", "--timeout", "-E", "--conflict-exit-code"]), leadingOperands: 1 },
  ],
  ["caffeinate", { valueOptions: new Set(["-t", "-w"]) }],
  ["arch", { valueOptions: new Set(["-arch", "-d", "-e"]) }],
  // T-1663: more Linux wrappers, value options from their manuals (util-linux `chrt`/`taskset`/`runuser`, shadow
  // `sg`, `numactl`, expect's `unbuffer`). As above, options with no value are left out and read as unknown. The
  // options whose value is a shell command — `runuser -c`/`--command`/`--session-command`, `sg -c` — are not
  // value options, like `flock -c`. `runuser` does not raise privileges (root uses it to drop them), so it is not
  // `elevates`. numactl's shared-memory options are left out: that form runs no command.
  [
    "chrt",
    {
      valueOptions: new Set([
        "-T",
        "--sched-runtime",
        "-P",
        "--sched-period",
        "-D",
        "--sched-deadline",
        "-U",
        "--clamp-min",
        "-X",
        "--clamp-max",
      ]),
      leadingOperands: 1,
      leadingOperandShape: /^\d+$/,
    },
  ],
  ["taskset", { valueOptions: new Set(), leadingOperands: 1 }],
  ["unbuffer", { valueOptions: new Set() }],
  [
    "runuser",
    {
      valueOptions: new Set([
        "-u",
        "--user",
        "-g",
        "--group",
        "-G",
        "--supp-group",
        "-s",
        "--shell",
        "-w",
        "--whitelist-environment",
      ]),
    },
  ],
  ["sg", { valueOptions: new Set(), leadingOperands: 1 }],
  [
    "numactl",
    {
      valueOptions: new Set([
        "-i",
        "--interleave",
        "-w",
        "--weighted-interleave",
        "-m",
        "--membind",
        "-N",
        "--cpunodebind",
        "-C",
        "--physcpubind",
        "-p",
        "--preferred",
        "-P",
        "--preferred-many",
      ]),
    },
  ],
]);

/** Shell keywords that a command may directly follow. */
export const SHELL_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "if",
  "while",
  "until",
  "then",
  "do",
  "else",
  "elif",
  "!",
]);

/**
 * The commands whose every operand but the flags is a file they write (`writesOperands`). Every check that reads what
 * such a command writes takes the operands from `readWrittenOperands`, and the checks that need only the name read this
 * set, so a command added with the mark is a write target for all of them.
 */
export const OPERAND_WRITING_COMMANDS: ReadonlySet<string> = new Set(
  [...SHELL_COMMANDS].filter(([, entry]) => entry.writesOperands === true).map(([name]) => name),
);

/** Whether `name` (already a command name, as the caller reads it) writes every operand but its flags. */
export function writesOperands(name: string | undefined): boolean {
  return name !== undefined && OPERAND_WRITING_COMMANDS.has(name);
}

/** The effects that change what a command names — every effect but `read` and `unknown`. */
const CHANGING_EFFECTS: readonly ShellEffect[] = ["delete", "move", "overwrite", "write"];

/**
 * The names whose own effect (the vocabulary entry, not one an option gives) is one of `effects`, for a check
 * that declares its part of the vocabulary. `find` is `read` here even though `find -delete` reads as `delete`.
 */
export function commandsWithEffect(effects: readonly ShellEffect[]): ReadonlySet<string> {
  return new Set([...SHELL_COMMANDS].filter(([, entry]) => effects.includes(entry.effect)).map(([name]) => name));
}

/**
 * The commands that change what they name by themselves — every effect but `read` and `unknown`. The file-change
 * sign (`commandMutates` in `shell-mutation.ts`) and the personal-layer reason (`private-file-write.ts`) read this
 * list; changing through an option (`sed -i`, `curl -o`, `find -delete`) is `FLAG_WRITING_COMMANDS`.
 */
export const CHANGING_COMMANDS: ReadonlySet<string> = commandsWithEffect(CHANGING_EFFECTS);

/**
 * The commands that change files through an option (`sed -i`, `curl -o`, `find -delete`), each with a pattern for
 * that option. The file-change sign (`commandMutates`) and the personal-layer reason (`private-file-write.ts`) both
 * read this map, so a command added to the vocabulary with a `writingFlag` or a changing `writingOptions` entry is a
 * change for both (T-1622, T-1677). From `writingOptions` only the options with a changing effect count: `find
 * -exec` (`unknown`) runs a command whose words the change sign already reads on their own (`-exec rm`), and
 * counting it would make `find … -exec grep` a change. The option pattern takes any number of leading dashes and
 * any case, as `effectOf` reads them, and the whole word (`-deletex` is not `-delete`).
 */
export const FLAG_WRITING_COMMANDS: ReadonlyMap<string, RegExp> = new Map(
  [...SHELL_COMMANDS].flatMap(([name, entry]) => {
    if (entry.writingFlag) return [[name, entry.writingFlag.pattern] as const];
    const changing = [...(entry.writingOptions ?? [])]
      .filter(([, effect]) => CHANGING_EFFECTS.includes(effect))
      .map(([option]) => option);
    return changing.length > 0 ? [[name, new RegExp(`^-+(?:${changing.join("|")})$`, "i")] as const] : [];
  }),
);

/**
 * A pattern for every writing option of a command (`find -delete`, `-exec` …), whatever its effect, with any number
 * of leading dashes and any case: the read guess (`guessBashMode` in `path-escape.ts`) calls a command with any of
 * them a write, while `FLAG_WRITING_COMMANDS` keeps only the changing ones. Undefined when the command has none.
 */
export function writingOptionPattern(name: string): RegExp | undefined {
  const options = SHELL_COMMANDS.get(name)?.writingOptions;
  return options === undefined ? undefined : new RegExp(`^-+(?:${[...options.keys()].join("|")})$`, "i");
}

/** Characters that let the shell rewrite an option word (`-[d]elete`, `-del?te`, `-{delete,y}`). */
const OPTION_REWRITING_CHARS = /[*?[{]/;
/** A brace alternative that starts with a dash (`{-delete,}`, `{a,-delete}`). */
const DASH_ALTERNATIVE = /[{,]-/;

/**
 * Whether the shell could pass this token to a command as one of the options `pattern` matches (T-1691 — the one
 * judgement the read guess, the file-change sign and the personal-layer reason share; it used to live in the read
 * guess alone, so `find x -[d]elete` was a write there and no change for the other two). Leans to "yes": quotes and
 * backslashes are dropped as the shell drops them (`'-delete'`, `-de""lete`, `\-delete`), and a token the shell may
 * still rewrite counts — a dash word with glob or brace characters (`-[d]elete`, `-{delete,x}`), a word that opens
 * with a brace one of whose alternatives starts with a dash (`{-delete,}` expands to `-delete` — T-1706; with text
 * before the brace, `x{-a,}`, every expansion starts with that text, so it is no option), or any expansion other
 * than `$HOME` (`$X`: the shell is persistent, so an earlier `export X=-delete` can remain). Accepted
 * over-approval: such shapes in a value position (`-name '-*'`, `sed -n '$p'`) count too.
 *
 * Accepted limit (T-1716, user decision 2026-11-27): a word that starts with a glob (`*`, `?delete`, `[-]delete`)
 * is no option here, though the shell expands it to the name of a dash file in the folder (`find . *` gets
 * `-delete` when a file of that name is there). Counting those would make every `find . *` and the like a write,
 * and asking that often wears the approvals out; the kernel boundary stays the first line of defense (spec PM-12).
 *
 * The `$` rule is not narrowed to the `$` the shell expands (T-1707, accepted 2026-11-27 by the user): the token
 * comes with its quotes already dropped — by the lexer's argument reading and by the change sign's own cut of
 * the command (`writesThroughHiddenFlag` in `shell-mutation.ts`) — so `'$p'` and `$p` reach this function as the
 * same text, and the quoted one cannot be told apart without that second reading going away.
 */
export function mayBeWritingOption(rawToken: string, pattern: RegExp): boolean {
  const token = rawToken.replace(/['"\\]/g, "");
  if (token.replace(/\$\{HOME\}|\$HOME(?!\w)/g, "").includes("$")) return true;
  if (token.startsWith("-") && OPTION_REWRITING_CHARS.test(token)) return true;
  if (token.startsWith("{") && DASH_ALTERNATIVE.test(token)) return true;
  return pattern.test(token);
}

/** The wrappers that raise privileges (`sudo`, `doas`). */
export const ELEVATING_WRAPPERS: ReadonlySet<string> = new Set(
  [...SHELL_WRAPPERS].filter(([, entry]) => entry.elevates).map(([name]) => name),
);

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function baseName(text: string): string {
  return text.slice(text.lastIndexOf("/") + 1);
}

function hasSubstitution(word: ShellReadWord): boolean {
  return (word.substitutions?.length ?? 0) > 0;
}

/**
 * Reads which word of one piece is the command and what it does. Skipped before the command word: variable
 * assignments, reserved words, wrappers (by basename) and options (`-…`) — with the value of a wrapper's value
 * option and the operands a wrapper takes before its command (`leadingOperands`) — and redirect operands wherever they
 * stand among these (`nice -n > f 5 rm`), which leave the reading as sure as it was. `index` counts every word given, the
 * skipped ones too, and `operands` keeps the redirect operands after the command. A word that holds a
 * substitution is still skipped by its text (`$(true)nohup rm` runs `nohup rm`), but the reading is then unsure;
 * as the command word it gives no name.
 */
export function readCommandPosition<W extends ShellReadWord>(words: readonly W[]): ShellCommandReading<W> {
  /** The first word at or after `from` that the shell passes on instead of opening. */
  const argumentAt = (from: number): number => {
    let at = from;
    while (words[at]?.redirectOperand === true) at += 1;
    return at;
  };
  const stripped: string[] = [];
  let certain = true;
  let wrapper: WrapperEntry | undefined;
  let leadingLeft = 0;
  let index = argumentAt(0);
  while (index < words.length) {
    const word = words[index]!;
    const text = word.text;
    // An operand the last wrapper takes before its command (`timeout 5`): skipped, never the command. A word
    // without the shape the wrapper asks for ends the operands — it is the command (`chrt -o rm`).
    if (leadingLeft > 0 && !text.startsWith("-") && wrapper?.leadingOperandShape?.test(text) === false) {
      leadingLeft = 0;
    }
    if (leadingLeft > 0 && !text.startsWith("-")) {
      if (hasSubstitution(word)) certain = false;
      leadingLeft -= 1;
      index = argumentAt(index + 1);
      continue;
    }
    const base = baseName(text);
    const skippable =
      ASSIGNMENT_RE.test(text) || SHELL_RESERVED_WORDS.has(text) || text.startsWith("-") || SHELL_WRAPPERS.has(base);
    if (!skippable) break;
    if (hasSubstitution(word)) certain = false;
    if (ASSIGNMENT_RE.test(text)) {
      index = argumentAt(index + 1);
    } else if (SHELL_RESERVED_WORDS.has(text)) {
      stripped.push(text);
      index = argumentAt(index + 1);
    } else if (text.startsWith("-")) {
      if (wrapper?.valueOptions.has(text) === true) {
        index = argumentAt(argumentAt(index + 1) + 1);
      } else {
        // An option the vocabulary does not know may take the next word as its value.
        if (wrapper === undefined || !/^--?[A-Za-z]+=/.test(text)) certain = false;
        index = argumentAt(index + 1);
      }
    } else {
      wrapper = SHELL_WRAPPERS.get(base)!;
      leadingLeft = wrapper.leadingOperands ?? 0;
      stripped.push(base);
      if (wrapper.readsInput === true) certain = false;
      index = argumentAt(index + 1);
    }
  }
  const commandWord = words[index];
  const name = commandWord === undefined || hasSubstitution(commandWord) ? undefined : baseName(commandWord.text);
  const operands = words.slice(index + 1);
  const entry = name === undefined ? undefined : SHELL_COMMANDS.get(name);
  return {
    name,
    effect: entry === undefined || name === undefined ? "unknown" : effectOf(name, entry, operands),
    stripped,
    index: Math.min(index, words.length),
    operands,
    followsLink: entry?.followsLink === true,
    certain: certain && name !== undefined,
  };
}

/**
 * The effect of a known command given its operands: an in-place flag or a writing option changes it. A word that
 * names the option exactly gives that option's effect. Failing that, a word that may still become one once the shell
 * rewrites it (`find x -[d]elete`, `sed -[i]`, `$OPT` — `mayBeWritingOption`, the judgement the file-change sign and
 * the read guess share, T-1704) gives `unknown`: which option it turns into, if any, is not in the text, and naming
 * one (`sed -n '$p' f` as `overwrite`) would state a fact the reading does not have.
 */
function effectOf(name: string, entry: CommandEntry, operands: readonly ShellReadWord[]): ShellEffect {
  const flag = entry.writingFlag;
  if (flag !== undefined && operands.some((word) => flag.pattern.test(word.text))) return flag.effect;
  const optionPattern = writingOptionPattern(name);
  if (entry.writingOptions !== undefined && optionPattern !== undefined) {
    const found: ShellEffect[] = [];
    let hidden = false;
    for (const word of operands) {
      const option = /^-+(.+)$/.exec(word.text)?.[1]?.toLowerCase();
      const effect = option === undefined ? undefined : entry.writingOptions.get(option);
      if (effect !== undefined) found.push(effect);
      else if (mayBeWritingOption(word.text, optionPattern)) hidden = true;
    }
    // A hidden option may be any of them, `unknown` ones included, so it weighs like an exact `unknown`.
    if (found.includes("unknown") || hidden) return "unknown";
    if (found.length > 0) return found[0]!;
  }
  if (flag !== undefined && operands.some((word) => mayBeWritingOption(word.text, flag.pattern))) return "unknown";
  return entry.effect;
}

/** An operand of a command that writes its operands, with the marks a check may leave it out by. */
export type WrittenOperand<W extends ShellReadWord> = {
  readonly word: W;
  /** Starts with `-`: an option, or `-` alone. After `--` such a word is a file; the mark does not tell them apart. */
  readonly dashWord: boolean;
  /** The shell opens it, not the command (`in` of `tee f < in`). Always false for a reading that drops those words. */
  readonly redirectOperand: boolean;
};

/**
 * The operands of a command that writes them (`tee` — `writesOperands`), from a reading of one piece, in command-text
 * order; nothing for any other command. The one place this is read (T-2298, user decision 2026-12-25): five checks each
 * had their own copy, one more with every new check.
 *
 * Nothing is left out here. Whether a dash word or a redirect operand counts, and at which command position the check
 * looks (`reading.index`), is the caller's decision: a check that refuses reads broadly, a guess that lets something
 * through reads narrowly, so one filter for all would change some check's answer.
 */
export function readWrittenOperands<W extends ShellReadWord>(
  reading: ShellCommandReading<W>,
): readonly WrittenOperand<W>[] {
  if (!writesOperands(reading.name)) return [];
  return reading.operands.map((word) => ({
    word,
    dashWord: word.text.startsWith("-"),
    redirectOperand: word.redirectOperand === true,
  }));
}

/** A file a command writes through an option's value: the operand word holding it, and the value's text. */
export type FlagWrittenFile<W extends ShellReadWord> = {
  readonly word: W;
  /** The whole word when the value stands alone; the attached part (`out.txt` of `-oout.txt`, `--output=out.txt`). */
  readonly text: string;
};

/**
 * The files a command writes through the values of its writing options (`fileValues`, T-1678), from a reading of
 * one piece, in command-text order. A long name given exactly takes the next word, `--name=value` the part after
 * `=`. A short-option cluster is read from the left, as getopt reads it (T-1726): a letter that takes a value other
 * than a file (`valueLetters`) ends it — the rest is that value (`-P/tmp/data`, `-HAccept:abc`), so nothing is given;
 * a file letter ends it with the rest as the file (`-ofile`, `-sSofile`) or, when nothing follows it, the next word
 * (`-o f`, `-sSLo f`); any other letter is a flag and the reading goes on. A missing next word gives nothing.
 */
export function readFlagWrittenFiles<W extends ShellReadWord>(
  reading: ShellCommandReading<W>,
): readonly FlagWrittenFile<W>[] {
  const entry = reading.name === undefined ? undefined : SHELL_COMMANDS.get(reading.name);
  const values = entry?.fileValues;
  if (values === undefined) return [];
  const valueLetters = entry?.valueLetters ?? "";
  const { operands } = reading;
  const files: FlagWrittenFile<W>[] = [];
  const takeNext = (at: number): void => {
    const next = operands[at + 1];
    if (next !== undefined) files.push({ word: next, text: next.text });
  };
  for (let at = 0; at < operands.length; at++) {
    const word = operands[at]!;
    const text = word.text;
    if (text.startsWith("--")) {
      const eq = text.indexOf("=");
      const name = eq < 0 ? text.slice(2) : text.slice(2, eq);
      if (!values.long.includes(name)) continue;
      if (eq < 0) takeNext(at);
      else files.push({ word, text: text.slice(eq + 1) });
    } else if (text.startsWith("-") && text.length > 1) {
      const letters = text.slice(1);
      for (let i = 0; i < letters.length; i++) {
        const letter = letters[i]!;
        if (valueLetters.includes(letter)) break;
        if (!values.short.includes(letter)) continue;
        const rest = letters.slice(i + 1);
        if (rest.length === 0) takeNext(at);
        else files.push({ word, text: rest });
        break;
      }
    }
  }
  return files;
}

/**
 * The file operands a command edits in place once its writing flag is given (`operandFiles`, T-1698), from a reading
 * of one piece, in command-text order: `sed -i s/a/b/ f` gives `f`. Options are read wherever they stand (GNU
 * permutes them) until `--`. With a script option (`-e`, `-f`) every operand is a file; without one the first operand
 * is the script. `-` (standard input) is no file. Nothing is given when the flag is not there as written (a flag the
 * shell may still make, `sed -[i]`, is not read — the reading has no fact to give), or when a word is an option the
 * table does not list (it may take the next word): the narrow side of a guess. A value missing at the end gives
 * nothing more. These are operands, not option values: `readFlagWrittenFiles` gives the values.
 */
export function readOperandWrittenFiles<W extends ShellReadWord>(
  reading: ShellCommandReading<W>,
): readonly FlagWrittenFile<W>[] {
  const flag = reading.name === undefined ? undefined : SHELL_COMMANDS.get(reading.name)?.writingFlag;
  const table = flag?.operandFiles;
  if (flag === undefined || table === undefined) return [];
  const { operands } = reading;
  const positionals: W[] = [];
  let flagged = false;
  let scriptGiven = false;
  let optionsEnded = false;
  for (let at = 0; at < operands.length; at++) {
    const word = operands[at]!;
    const text = word.text;
    if (optionsEnded || !text.startsWith("-") || text === "-") {
      positionals.push(word);
      continue;
    }
    if (text === "--") {
      optionsEnded = true;
      continue;
    }
    if (text.startsWith("--")) {
      const eq = text.indexOf("=");
      const name = eq < 0 ? text.slice(2) : text.slice(2, eq);
      if (table.script.long.includes(name) || table.values.long.includes(name)) {
        if (table.script.long.includes(name)) scriptGiven = true;
        if (eq < 0) at += 1;
      } else if (flag.pattern.test(text)) {
        flagged = true;
      } else if (eq >= 0 || !table.plain.long.includes(name)) {
        return [];
      }
      continue;
    }
    for (let i = 1; i < text.length; i++) {
      const letter = text[i]!;
      const last = i === text.length - 1;
      if (letter === table.flagLetter) {
        flagged = true;
        // A bare flag: BSD's separate suffix word, when it is one GNU cannot mean as a script (see `flagLetter`).
        const next = operands[at + 1];
        if (last && next !== undefined && (next.text === "" || next.text.startsWith("."))) at += 1;
        break;
      }
      if (table.script.short.includes(letter) || table.values.short.includes(letter)) {
        if (table.script.short.includes(letter)) scriptGiven = true;
        if (last) at += 1;
        break;
      }
      if (!table.plain.short.includes(letter)) return [];
    }
  }
  if (!flagged) return [];
  return (scriptGiven ? positionals : positionals.slice(1))
    .filter((word) => word.text !== "-")
    .map((word) => ({ word, text: word.text }));
}

/**
 * The operand word that is the program the command runs (`programOperand`, T-1909), from a reading of one piece:
 * `awk -F: '/a/,/b/' f` gives the word `/a/,/b/`. Options are read up to the first operand or `--`; a value option
 * standing alone takes the next word. Nothing is given when the command has no such operand, an option names a
 * program file (`-f`, `--file` — every operand is then a file), an option is not in the table, or no operand
 * follows. Redirect operands (`redirectOperand`) are not arguments: `awk '/re/' < /x` gives `/re/`, never `/x`.
 * A word holding a substitution is still the program: the shell expands it, but awk runs the result as program text.
 */
export function readProgramOperand<W extends ShellReadWord & { readonly redirectOperand?: true }>(
  reading: ShellCommandReading<W>,
): W | undefined {
  const table = reading.name === undefined ? undefined : SHELL_COMMANDS.get(reading.name)?.programOperand;
  if (table === undefined) return undefined;
  const args = reading.operands.filter((word) => word.redirectOperand !== true);
  for (let at = 0; at < args.length; at++) {
    const word = args[at]!;
    const text = word.text;
    if (text === "--") return args[at + 1];
    if (!text.startsWith("-") || text === "-") return word;
    if (text.startsWith("--")) {
      const eq = text.indexOf("=");
      const name = eq < 0 ? text.slice(2) : text.slice(2, eq);
      if (table.programFile.long.includes(name)) return undefined;
      if (table.values.long.includes(name)) {
        if (eq < 0) at += 1;
      } else if (eq >= 0 || !table.plain.long.includes(name)) {
        return undefined;
      }
      continue;
    }
    for (let i = 1; i < text.length; i++) {
      const letter = text[i]!;
      if (table.programFile.short.includes(letter)) return undefined;
      if (table.values.short.includes(letter)) {
        if (i === text.length - 1) at += 1;
        break;
      }
      if (!table.plain.short.includes(letter)) return undefined;
    }
  }
  return undefined;
}

/** Short options of `mv` (GNU and BSD) that take no value and leave the destination where it is. */
const MOVE_FLAG_LETTERS: ReadonlySet<string> = new Set(["b", "f", "i", "n", "u", "v", "Z"]);
/** Long options of `mv` that take no value (an optional `=value` is allowed) and leave the destination in place. */
const MOVE_LONG_FLAGS: ReadonlySet<string> = new Set([
  "backup",
  "context",
  "debug",
  "force",
  "interactive",
  "no-clobber",
  "strip-trailing-slashes",
  "update",
  "verbose",
]);
/** A `$` other than the home and temporary-zone variables the path readers resolve themselves. */
const UNRESOLVED_EXPANSION = /\$(?!(?:HOME|TMPDIR)(?!\w)|\{(?:HOME|TMPDIR)\})/;
/** Characters that let the shell turn one destination word into several (`/tmp/*`, `{a,b}`). */
const EXPANDING_CHARS = /[*?[{]/;

/**
 * The word that names where `mv` puts what it moves, from the operands `readCommandPosition` gives (T-1593): the
 * value of `-t` / `--target-directory` when given (the option word itself for `-tDIR` and `--target-directory=DIR`),
 * otherwise the last argument. Redirect operands (`redirectOperand`) are not arguments.
 *
 * `undefined` whenever the destination is not sure, so a caller keeps judging every operand as moved — the side
 * the gate asked on before: an option that swaps or replaces the destination (`-T`, `--no-target-directory`,
 * `--exchange`, BSD `-h`), any option this list does not know (it may take the next word), an option after the
 * first argument (BSD `mv` reads it as an argument), `-t` twice, an operand with a substitution or a variable
 * other than `$HOME` / `$TMPDIR` (it may expand to several words or to an option), a destination with glob or
 * brace characters, and fewer than two arguments without `-t`.
 */
export function readMoveDestination<W extends ShellReadWord & { readonly redirectOperand?: true }>(
  operands: readonly W[],
): W | undefined {
  const args = operands.filter((word) => word.redirectOperand !== true);
  if (args.some((word) => hasSubstitution(word) || UNRESOLVED_EXPANSION.test(word.text))) return undefined;
  const positionals: W[] = [];
  let target: W | undefined;
  let targets = 0;
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    const text = word.text;
    if (optionsEnded || !text.startsWith("-") || text === "-") {
      positionals.push(word);
      continue;
    }
    if (positionals.length > 0) return undefined;
    if (text === "--") {
      optionsEnded = true;
      continue;
    }
    if (text.startsWith("--")) {
      const eq = text.indexOf("=");
      const name = eq < 0 ? text.slice(2) : text.slice(2, eq);
      if (name === "target-directory") {
        targets += 1;
        target = eq >= 0 ? word : args[++i];
      } else if (name === "suffix") {
        if (eq < 0) i += 1;
      } else if (!MOVE_LONG_FLAGS.has(name)) {
        return undefined;
      }
      continue;
    }
    for (let at = 1; at < text.length; at++) {
      const letter = text[at]!;
      if (letter === "t" || letter === "S") {
        const value = at + 1 < text.length ? word : args[++i];
        if (letter === "t") {
          targets += 1;
          target = value;
        }
        break;
      }
      if (!MOVE_FLAG_LETTERS.has(letter)) return undefined;
    }
  }
  if (targets > 1) return undefined;
  const destination =
    targets === 1 ? target : positionals.length >= 2 ? positionals[positionals.length - 1] : undefined;
  if (destination === undefined) return undefined;
  return EXPANDING_CHARS.test(destination.text.replace(/\$\{(?:HOME|TMPDIR)\}/g, "")) ? undefined : destination;
}
