/**
 * app/security/policies/elevated-exec-policy.ts
 *
 * The dangerous-command pre-check: bash calls that run a privilege, disk or download-to-shell command, as
 * the shared shell lexer reads them. Pure in-memory; no IO.
 */
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../../contracts/security/tool-policy.js";
import type { ShellCommandReadings } from "../../../contracts/security/shell-reading.js";
import { readShellCommandReadings } from "../../../core/security/shell-command-readings.js";
import { commandWordTexts } from "../../../core/security/shell-mutation.js";
import { ELEVATING_WRAPPERS, writesOperands } from "../../../core/security/shell-command-reading.js";

// A blocklist is inherently bypassable (variables, encoding), so treat it only as one layer of defense in
// depth and keep the workspace approval gate as the first line.
//
// ## How the command is read (T-779)
//
// Command-name patterns are matched against the **shared lexer's reading** (the argument reading), not the
// raw string: each piece's words joined by one space, once as whole words and once cut at their
// substitutions (`commandWordTexts`). Quotes, escapes, substitutions, heredoc bodies and comments are thus
// read the way the bash gate reads them, so `'r'm -rf /`, `\sudo ls` and `rm$(echo " ")-rf /` are seen. The
// patterns still allow a separator or `(` before the name, which catches shell text inside one word
// (`bash -c "x;sudo y"`).
//
// Operator patterns (`:(){`, `> /dev/sd…`, `curl … | sh`) depend on characters the lexer drops from words,
// so they are still matched against the raw string as well — a plain character check, over-matching on
// purpose like the `>` check in `shell-mutation.ts`. The lexer adds what quotes hide from that check: a write
// target on a disk device and a download piped into a shell.
//
// The lexer reads `tee` operands as write targets only when `tee` is the literal first word, so a device behind
// a path (`/usr/bin/tee /dev/rdisk2`), a wrapper (`env tee`, `nice tee`) or an assignment would pass the target
// check alone. When bypass is on or an approval covers the node, this check is the only layer
// (`disk-device-write-opened` in the protection ledger), so it also reads the command position of every piece,
// where those are stripped (T-1839). The lexer is left as it is: its other readers judge `tee` in their own way.
//
// The folder part of a name pattern takes plain path letters only, so a command word behind `$TMPDIR`, `~` or another
// character (`$TMPDIR/rm -rf x`, `~/l/sudo ls`) passed while the bare name is refused. The bash gate no longer asks
// about a word that only runs a system program (T-2037), which had covered that by accident, so the command position
// is also read by name alone. Widening the patterns' folder part instead would reach operands
// (`cat ~/notes/shutdown.md`). Only whole names count: `~/bin/shutdown-check` is another program.
//
// The reading comes from the policy context (`PolicyContext.shell`, read once by the tool-call funnel — T-1585);
// a context without it is read through the same function, never let through for lacking it.
//
// The reading was compared with the old string match on a table before it replaced it
// (`test/app/security/policies/elevated-exec-readings.test.ts`): no cell is refused less.
//
// The rm pattern is separate so the denial reason can point to an alternative (`delete_file`).
// Shell text cannot prove that an rm target is inside the sandbox, so no path scope is attempted; deletion
// is handled by `delete_file`, which takes the path as an argument.

// rm -rf / rm -fr — allows path prefixes, split flags (-r -f), and repeated spaces
const RM_PATTERN = /(?:^|[\s;&|(])(?:[\w./-]*\/)?rm\s+(?:-\S*\s+)*-\S*[rf]/;

/** Dangerous command names, matched against the lexer reading. */
const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  // sudo / doas (the vocabulary's elevating wrappers, `shell-command-reading.ts`) — allows path prefixes
  new RegExp(String.raw`(?:^|[\s;&|(])(?:[\w./-]*\/)?(?:${[...ELEVATING_WRAPPERS].join("|")})\b`),
  // chmod 777-style modes (world-writable/exec) — allows path prefixes
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?chmod\s+[0-7]*[2-7]?7[0-7]{0,2}\b/,
  // dd if= (overwrites a disk)
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?dd\s+.*\bif=/,
  // mkfs.* (formats a filesystem)
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?mkfs\b/,
  // shutdown / reboot / halt / poweroff
  /(?:^|[\s;&|(])(?:[\w./-]*\/)?(?:shutdown|reboot|halt|poweroff)\b/,
];

/**
 * Disk device names, matched as prefixes right after `/dev/`. `rdisk` is the macOS raw node of `disk`;
 * `vd`, `xvd` and `mmcblk` are Linux disks (virtio, Xen, SD/eMMC) (T-1778).
 * The redirect pattern and the write-target check both read this list, so they cannot name different devices.
 */
const DISK_DEVICE_NAMES = ["sd", "nvme", "disk", "rdisk", "hd", "vd", "xvd", "mmcblk"] as const;
/** The start of a disk device path, as a pattern source. */
const DISK_DEVICE_PATH = String.raw`\/dev\/(?:${DISK_DEVICE_NAMES.join("|")})`;

/** Dangerous operator shapes, matched against the raw string and the lexer reading. */
const DANGEROUS_OPERATOR_PATTERNS: readonly RegExp[] = [
  // fork bomb
  /:\s*\(\s*\)\s*\{/,
  // Redirects to a disk device (`DISK_DEVICE_NAMES`)
  new RegExp(String.raw`>\s*${DISK_DEVICE_PATH}`),
  // Remote script piped to a shell: curl/wget ... | sh/bash
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:[\w./-]*\/)?(?:ba|z|da|k)?sh\b/,
];

/** A write target on a disk device (`> '/dev/sda'`, `tee /dev/rdisk2`). */
const DISK_DEVICE = new RegExp(`^${DISK_DEVICE_PATH}`);
/** A download command named in a piece. */
const DOWNLOAD_COMMAND = /\b(?:curl|wget)\b/;
/** A shell as the first word of the piece a download is piped into (`sh`, `/bin/bash`). */
const SHELL_COMMAND = /^(?:.*\/)?(?:ba|z|da|k)?sh$/s;

/**
 * The texts the command-name patterns are matched against: per piece of the lexer's argument reading, the
 * words joined by one space — once as whole words, once cut where substitutions stood (their output can split
 * a word: `rm$(echo " ")-rf /` runs `rm -rf /`).
 */
function commandReadings(shell: ShellCommandReadings): string[] {
  const texts: string[] = [];
  for (const { words } of shell.arguments) {
    texts.push(words.map((word) => word.text).join(" "));
    if (words.some((word) => word.substitutions.length > 0)) {
      texts.push(
        words.flatMap((word) => (word.substitutions.length > 0 ? commandWordTexts(word).slice(1) : [word.text])).join(" "),
      );
    }
  }
  return texts;
}

/** A command name the name patterns may be asked about alone: one word, or `mkfs.<type>`. */
const WHOLE_NAME = /^(?:\w+|mkfs\.\w+)$/;

/**
 * Each piece that runs a command behind a folder, as if it were written by its bare name: the elevating wrappers
 * stripped before the command (`~/l/sudo ls` → `sudo ls`) and the command with its operands.
 */
function bareNameReadings(shell: ShellCommandReadings): string[] {
  return shell.arguments.flatMap(({ words, position }) => {
    const operands = position.operands.map((word) => word.text);
    const named =
      position.name !== undefined && WHOLE_NAME.test(position.name) && words[position.index]?.text.includes("/") === true
        ? [[position.name, ...operands].join(" ")]
        : [];
    return [...position.stripped.filter((name) => ELEVATING_WRAPPERS.has(name)), ...named];
  });
}

/**
 * Whether a command that writes its operands, read behind paths, wrappers and assignments, names a disk device
 * among them (`env tee /dev/sda`). The argument reading is read because it also lists the pieces inside subshells
 * and substitutions with their command position (`(env tee /dev/sda)`). Dash words are options, as the lexer reads
 * `tee` operands; redirect operands are opened by the shell, not by the command, and the redirect check reads them.
 */
function operandWritesDisk(shell: ShellCommandReadings): boolean {
  return shell.arguments.some(
    ({ position }) =>
      writesOperands(position.name) &&
      position.operands.some(
        (word) => word.redirectOperand !== true && !word.text.startsWith("-") && DISK_DEVICE.test(word.text),
      ),
  );
}

/** Whether a piece writes to a disk device, or a download is piped into a shell, as the lexer reads it. */
function operatorDangerInPieces(shell: ShellCommandReadings): boolean {
  if (operandWritesDisk(shell)) return true;
  const pieces = shell.pieces;
  return pieces.some((piece, index) => {
    const targets = [...piece.writeTargets, ...piece.nestedWriteTargets];
    if (targets.some((target) => DISK_DEVICE.test(target.text))) return true;
    const next = pieces[index + 1];
    if (!piece.piped || next === undefined || next.words.length === 0) return false;
    const downloads = piece.words.some((word) => DOWNLOAD_COMMAND.test(word.text)) || DOWNLOAD_COMMAND.test(piece.source);
    return downloads && SHELL_COMMAND.test(next.words[0]!.text);
  });
}

/** Class of a dangerous command, used to pick the denial reason. `undefined` means not dangerous. */
export type ElevatedExecClass = "file-delete" | "other";

/**
 * Denies bash calls that run a dangerous command, as the shared lexer reads it (see above).
 * Non-bash tools always pass. Missing command always passes (unknown = safe assumption).
 *
 * `classify()` exists only to choose the denial reason; its verdict is the same as `check()`.
 * Changing `check()`'s return type would destabilize the whole `ToolPolicy` contract, so it is separate.
 */
export class ElevatedExecPolicy implements ToolPolicy {
  classify(context: PolicyContext): ElevatedExecClass | undefined {
    if (context.toolName !== "bash" || !context.command) return undefined;
    const command = context.command;
    const shell = context.shell ?? readShellCommandReadings(command);
    const readings = [...commandReadings(shell), ...bareNameReadings(shell)];
    if (readings.some((text) => RM_PATTERN.test(text))) return "file-delete";
    const named = readings.some((text) => DANGEROUS_COMMAND_PATTERNS.some((p) => p.test(text)));
    const operator = [command, ...readings].some((text) => DANGEROUS_OPERATOR_PATTERNS.some((p) => p.test(text)));
    return named || operator || operatorDangerInPieces(shell) ? "other" : undefined;
  }

  check(context: PolicyContext): PolicyVerdict {
    return this.classify(context) ? "deny" : "allow";
  }
}
