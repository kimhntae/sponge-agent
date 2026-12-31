/**
 * adapters/providers/claudecode/executor.ts
 *
 * Runs one attempt on the Claude Code CLI: spawns `claude` with the session's prompt, settings (the kernel
 * sandbox translated to `--settings`), and the sponge MCP server for tools, then turns its stream-json
 * output into the runtime's chunks, tool events, usage, and final result.
 *
 * Unlike the API providers, the model here runs its own agent loop in a child process, so this file also
 * owns what that implies: process lifetime and abort, credential scanning of streamed text, the MCP tool
 * timeout passed through the environment, and learning the model's context window from the CLI's report.
 *
 * A conversation run also continues the CLI session of the previous turn when it safely can
 * (`cli-session.ts`), so the earlier turns are read from the prompt cache instead of being written again.
 * A conversation seat's run also keeps its `claude` process for the next turn when the assembly switches it on
 * (`warmIdleMs`, T-1918): the next turn is written to the same process's stdin instead of spawning a new one, which
 * saved about half the time over eight turns (`warm-cli-processes.ts`). The process is used again only where a resume
 * would be (`planCliSession`) and with the same launch arguments; every turn's own `init` is checked. Spawning and the
 * stdout lines belong to `cli-process.ts`; reading one turn is `_runTurn`, the same for a kept process and one used once.
 * A run that sent the CLI a picture — the user's own or a tool's — removes that CLI session when it ends instead
 * (`cli-session-files.ts`): the CLI keeps the picture in its own files, outside sponge's data folder.
 *
 * The user's pictures (T-2232) go as image blocks of a stream-json user line. A process used once takes plain text
 * otherwise; for a turn with pictures it gets `--input-format stream-json` and one line. They pass the two layers that stop
 * the CLI from reading `@path` (`buildSettingsArgs`): measured 2026-12-24 on claude 2.1.358 with both on, 18 of 18 seen.
 * A picture the CLI cannot decode is dropped by it without a word, so this executor cannot report it.
 *
 * The user's PDF (T-2410) goes the same way as a document block, and everything said of a sent picture holds for it: the
 * trace, the log cause and the CLI session's removal are the pictures'. One the API refuses the CLI takes out by itself and
 * asks on, telling the model nothing; so at the CLI's line about it (`isClaudeRefusedRequest`) the process is ended and
 * the turn runs once more without the PDF, with the note every provider's model gets. A file over the CLI's own size limit
 * is dropped without any line, which is why the limit is the router's to keep (`turnPdf` of the descriptor).
 *
 * Every other CLI session a conversation started is removed when that sponge session ends or the Gateway stops
 * (`session-ends.ts`, T-1878): the CLI keeps the whole conversation, tool results included, outside sponge's data
 * folder, where deleting the project or starting a new conversation would not reach it. The executor therefore keeps,
 * per store key, every CLI session id it passed (`startedSessions`) — not only the last one, since a turn that starts
 * a fresh session leaves the previous one behind.
 *
 * A tool result with a picture is recorded as its result text only, like every other provider (T-1873,
 * `extractBlockContent`). This relies on the CLI keeping the MCP response's blocks in order, measured 2026-12-04
 * (claude 2.1.336): it passes them through and only inserts its own `[Image: source: …]` text after each picture.
 *
 * The text a successful run returns is the text it streamed — every turn's, joined by `turn-join.ts` like the API
 * providers' (T-1998) — so the screen, the transcript and a scheduled result hold the same answer. The CLI's `result`
 * value is only the last turn's text: it decides whether the run ended without an answer (`cutOff: "empty"`), and it
 * stands in only when the last turn streamed nothing, e.g. its `assistant` line could not be read.
 */
import type { Locale } from "../../../contracts/config/locale.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { claudecodeText } from "./claudecode-text.js";
import { fillTemplate } from "../../../core/text/template.js";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../contracts/execution.js";
import { parseToolCallInput } from "../../../contracts/execution.js";
import { asRecord, isRecord, parseJsonRecord } from "../../../contracts/parse.js";
import { pickContextWindowFromUsage } from "../../../core/models/context-window.js";
import type { CredentialScanner } from "../../../contracts/security/monitor.js";
import { buildAttemptOnChunk } from "../_common/chunk-wrapper.js";
import { refusalForLog } from "../_common/picture-refusal.js";
import { pictureStandIn } from "../_common/picture-stand-in.js";
import { stripProviderModelPrefix } from "../../../contracts/providers/descriptor.js";
import type { KernelSandbox } from "../../../contracts/security/sandbox.js";
import { claudeSandboxSettings } from "./sandbox-claude-settings.js";
import { normalizeSandboxSpec } from "../../../platform/sandbox/normalize.js";
import { isNotFound } from "../../../platform/fs/errors.js";
import type { EmptyFolderWatch } from "../../../platform/fs/empty-folder-watch.js";
import { errorCode } from "../../../contracts/errors.js";
import { ProviderAuthError } from "../../../contracts/providers/auth-failure.js";
import { ProviderConnectionError } from "../../../contracts/providers/connection-failure.js";
import { CLAUDE_DENY_EVERY_READ, claudeCliEnv } from "../../../platform/config/claude-cli-env.js";
import {
  MCP_SERVER_ALLOW_TOKEN,
  MCP_SERVER_NAME,
  isolatesToSpongeTools,
  stripMcpPrefix,
} from "../../../core/mcp/tool-name.js";
import { removeTempFile, writeChildFile } from "./child-files.js";
import { claudeCliErrorText, isClaudeRefusedRequest, type ClaudeInit } from "../../../contracts/providers/claude-stream.js";
import {
  createClaudeStreamGate,
  isClaudeSuccessResult,
  type ClaudeGateStop,
} from "../../../core/mcp/claude-stream-gate.js";
import { nativeToolsOffArgs } from "../../mcp/server/native-tools.js";
import {
  planCliSession,
  recordAfterSuccess,
  type CliSessionInput,
  type CliSessionPlan,
  type CliSessionState,
} from "./cli-session.js";
import {
  discardCliSessionFiles,
  discardCliSessionsSync,
  discardCliTempFiles,
  type CliSessionDiscardOutcome,
} from "./cli-session-files.js";
import type { ClaudeCodeSessionEnds } from "./session-ends.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import type { TurnPicture } from "../../../contracts/sessions/turn-picture.js";
import { PDF_MIME_TYPE, type TurnPdf } from "../../../contracts/sessions/turn-pdf.js";
import { pdfStandIn, withoutTurnPdf } from "../_common/turn-pdf.js";
import { sessionKindOf } from "../../../core/routing/session-key-view.js";
import { CliProcess } from "./cli-process.js";
import { WarmCliProcesses, type WarmCliEntry, type WarmDiscardReason } from "./warm-cli-processes.js";

/** Why a CLI session is removed: a picture was sent to it, its sponge session ended, or the Gateway is stopping. */
type DiscardReason = "picture" | "session-end" | "shutdown";

/**
 * What one `claude` process left for the end of the run: whether a picture (the user's or a tool's) or the user's PDF was sent to it.
 */
type SpawnTrace = { pictureSent: boolean };

/** One CLI session whose files are being removed. */
type CliSessionRemoval = {
  readonly cliSessionId: string;
  readonly sessionKey: string;
  /** The wait for the CLI is over and its files are being removed now. */
  removing: boolean;
};

/** What `_runTurn` needs to read one turn: the run's callbacks and identity, and how the process is held. */
type TurnRead = {
  readonly onChunk: ((text: string) => void) | undefined;
  readonly onToolCall: ((id: string, name: string, input: unknown) => void) | undefined;
  readonly onToolResult: ((id: string, result: unknown, isError: boolean) => void) | undefined;
  readonly abortSignal: AbortSignal;
  readonly sessionKey: string;
  /** The model name passed to the CLI (prefix stripped). */
  readonly model: string;
  /** The requested model id (`cc-sonnet`), under which usage and the context window are recorded. */
  readonly usageModel: string;
  readonly workingDir: string;
  readonly isolation: ToolIsolationMode;
  readonly trace: SpawnTrace;
  /** `stdin` carries the user's pictures or PDF, so writing it marks the trace (T-2232). */
  readonly sendsPictures: boolean;
  /** `stdin` carries the user's PDF: a request refused before the model wrote anything rejects with `TurnPdfRefused`. */
  readonly sendsPdf: boolean;
  /** The process was just spawned with `--resume`: a failure before `init` is retried as a new session. */
  readonly resuming: boolean;
  /** The process is kept after the turn (T-1918): stdin stays open and the listener is cleared when the turn ends. */
  readonly keepProcess: boolean;
};

/** What a conversation turn on a kept process carries from `_run`. */
type WarmRun = {
  readonly plan: CliSessionPlan;
  readonly promptFor: (p: CliSessionPlan) => string;
  readonly sessionInput: CliSessionInput;
  readonly model: string;
  readonly systemPrompt: string | undefined;
  readonly settingsArgs: readonly string[];
  readonly workingDir: string;
};

/**
 * How long the end of a run waits for the CLI to exit before removing its session files. A run settles on the
 * `result` line or right after `kill()`, while the CLI may still be writing its session record; the bound keeps a
 * CLI that never exits from holding the run's end.
 */
const CLI_EXIT_WAIT_MS = 5_000;
/**
 * The same wait while the Gateway stops. The shutdown has already aborted the runs, and its resource step has a bound
 * of its own (`claudecode-sessions` in `entrypoints/gateway/assembly/gateway-core.ts`), so the wait is shorter.
 */
const CLI_EXIT_WAIT_ON_SHUTDOWN_MS = 1_000;
/**
 * How long a CLI sent SIGKILL is then waited for to be gone, at a session end and while the Gateway stops. In the stop,
 * this and the wait above stay under its bound.
 */
const CLI_KILLED_WAIT_MS = 500;

/**
 * What the `init` event verifies. The definition of "normal" differs per run.
 *
 * - `"mcp"`  — Only sponge MCP tools may be advertised, and the server must be connected.
 *              Zero tools means the MCP is dead, so it is a **failure**.
 * - `"none"` — Exactly zero tools must be advertised (`AttemptInput.toolsDisabled`). Zero is
 *              the intended normal state, and advertising any tool is a failure. This is the
 *              opposite verdict of `"mcp"`, so a single boolean cannot express it.
 */
type ToolIsolationMode = "mcp" | "none";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { UsageAggregator } from "../../../platform/observability/usage.js";
import { callOccupancy, hasReportedUsage, recordTokenUsage } from "../_common/token-utils.js";
import { lastTextStart, streamTurnText } from "../_common/turn-join.js";
import { KERNEL_CAPABILITIES } from "../../../core/security/kernel-capabilities.js";

const SYSTEM_PROMPT_INLINE_LIMIT = 4096;

/**
 * What the CLI puts in `api_error` of a failed `result` line when it could not reach the API (T-1982). Measured
 * 2026-12-13 (claude 2.1.346; a refused connection also on 2.1.340 and 2.1.341): a failed name lookup, a refused
 * connection, and one cut before or during the response all carry it; an HTTP error, a response timeout
 * (`request_timeout`) and a failed TLS handshake do not.
 *
 * Only this field of the `result` line is read. Its text is not: the words change with the CLI version, and a model can
 * answer with the same ones. Nor is the same field on an `assistant` line: the CLI writes that line for a failed call
 * and then may call again and go on.
 */
const CLI_CONNECTION_FAILED = "connection_failed";

/**
 * What the same field holds when the CLI has no login to call with (T-2119, measured 2026-12-19 on claude 2.1.353).
 * A credential the API refused leaves the field null and gives the HTTP status in `api_error_status` instead.
 */
const CLI_NO_CREDENTIAL = "no_credential";

/** The error for a failed `result` line, typed when its fields say why. `message` is what the user and the log get. */
function failureOfResult(line: Record<string, unknown>, message: string): Error {
  if (line["api_error"] === CLI_CONNECTION_FAILED) return new ProviderConnectionError(message);
  const status = line["api_error_status"];
  if (line["api_error"] === CLI_NO_CREDENTIAL || status === 401 || status === 403) return new ProviderAuthError(message);
  return new Error(message);
}

/**
 * The text a `tool_result` block leaves in the record.
 *
 * A result with a picture records only its first text block — the result text sponge's MCP server always sends first
 * (`McpToolCallResponse`). That is what every other provider records: the pictures and their notices go to the model
 * only (`contracts/tools/tool-picture.ts`). The CLI also inserts, right after each picture, a text block naming the
 * file it saved under `~/.claude/projects/…/tool-results/`, a path outside sponge's data folder (T-1873). The rule
 * relies on sponge's own response shape and on the CLI keeping the MCP blocks in order, not on the CLI's wording:
 * measured 2026-12-04 (claude 2.1.336, cc-haiku) — `[text, notice, image, notice, image]` came back as
 * `[text, notice, image, source line, notice, image, source line]`.
 *
 * A result without a picture records all its text blocks, joined.
 */
function extractBlockContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    if (hasImageBlock(content)) {
      const first = content.find((b: unknown) => asRecord(b)?.["type"] === "text");
      const text = asRecord(first)?.["text"];
      return typeof text === "string" ? text : "";
    }
    return content
      .map((b: unknown) => {
        if (typeof b === "string") return b;
        const text = asRecord(b)?.["text"];
        return typeof text === "string" ? text : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Whether a `tool_result` block's content carries a picture (`[text, image, …]` from a sponge tool). */
function hasImageBlock(content: unknown): boolean {
  return Array.isArray(content) && content.some((b: unknown) => asRecord(b)?.["type"] === "image");
}

/** Waits for `done`, but no longer than `ms`. */
async function waitAtMost(done: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([done, bound]);
  } finally {
    clearTimeout(timer);
  }
}

export type ClaudeCodeExecutorOptions = {
  /** The display language of the failure messages — they become the run's error and reach the user. */
  locale: Locale;
  credentialMonitor?: CredentialScanner;
  /** Structured log sink. When not passed, this executor does not log. */
  logger?: StructuredLogger;
  /**
   * MCP tool sovereignty wiring. Required: an mcp-config is built per process (a run's, or a kept
   * process's life) so that `claude -p` uses only
   * sponge tools, and the `init` event verifies that this isolation actually holds. There is no path that
   * starts `claude` with its native tools open; a run without tools goes through `toolsDisabled`.
   */
  mcp: ClaudeCodeMcpOptions;
  /**
   * The folder the MCP config and a long system prompt are written to for `claude` to read (`DataLayout.cliFilesDir`, made
   * by the assembly). Required, with no fallback: it must be a place no session can write (`child-files.ts`, spec PM-35).
   */
  childFilesDir: string;
  /**
   * Token usage aggregation, read by `/usage` (`usage.get`).
   * It is wired the same as the other four executors (it used to be missing for claudecode only,
   * so both screens were always empty, 2026-09-29 F-2).
   */
  usageAggregator?: UsageAggregator;
  /**
   * Receives the **actual** context window (`modelUsage.contextWindow`) reported by the CLI.
   * `model` is the requested model ID as is (`cc-sonnet`), so it is the measured value regardless of
   * which model an alias resolved to.
   */
  onContextWindow?: (model: string, contextWindow: number) => void;
  /**
   * The CLI's `projects` folder (`platform/config` `resolveClaudeCodeProjectsDir`). A conversation run that sent
   * the CLI a picture removes its CLI session from here when it ends (T-1869). When not passed, such a run logs
   * `claudecode.session.discard_failed` with `projects-dir-unknown` instead.
   */
  cliProjectsDir?: string;
  /**
   * The CLI's folder of temporary files (`platform/config` `resolveClaudeCodeTempDir`). Wherever a CLI session is
   * removed, its folder here goes too: the CLI leaves the user's pictures in it (T-2232). When not passed, it is left alone.
   */
  cliTempDir?: string;
  /**
   * The hub through which the assembly ends sponge sessions and stops the Gateway (`session-ends.ts`, T-1878). The
   * executor registers itself on it; without it nothing calls `endSession`/`endAll` from outside (tests, tools).
   */
  sessionEnds?: ClaudeCodeSessionEnds;
  /**
   * The fixed, empty folder a one-shot call (`toolsDisabled`) starts in when it names no `workingDir`
   * (`DataLayout.oneshotCliWorkDir`, made by the assembly — T-1884), with its watch that warns once when the folder is
   * found not empty. Every such call shares it and nothing removes it, so the CLI keeps one `projects` folder for them
   * all. Without it such a call fails before spawning: falling back to the gateway's own folder would mix that
   * folder's repository into the call (2026-10-12 F-1).
   */
  oneshotWorkFolder?: EmptyFolderWatch;
  /**
   * How long a conversation's `claude` process is kept without a turn (T-1918, `CLAUDECODE_WARM_IDLE_MS` from the
   * assembly). When set, a conversation seat's run keeps its process for the next turn; when not passed (tests and
   * tools that build the executor themselves), every run spawns and ends its own process.
   */
  warmIdleMs?: number;
};

export type ClaudeCodeMcpOptions = {
  /** Gateway MCP endpoint port (bound to 127.0.0.1). */
  readonly port: number;
  /** Token issued at run start, revoked at run end. */
  readonly issueToken: (sessionKey: string) => string;
  readonly revokeToken: (token: string) => void;
};

/**
 * Builds the arguments that decide which settings a `claude` run obeys: **no settings file at all**
 * (`--setting-sources ""`), and one `--settings` value from sponge — the kernel boundary (when there is
 * one), a deny rule for every read, and an empty `language`.
 *
 * **Why every settings file is switched off.** `claude` reads the user's own Claude Code settings and the
 * settings files in its working folder. Both made sponge depend on files it neither reads nor writes:
 * - A user setting naming a folder under `~/Documents` (`permissions.additionalDirectories`) stopped every
 *   run started by launchd: that `claude` does not inherit the terminal app's folder permission, so its
 *   `open()` of the folder blocks in macOS privacy protection, with no output, error or timeout
 *   (2026-10-13, always-on mode). A list setting cannot be overridden through `--settings` (lists merge).
 * - Hooks in `<working folder>/.claude/settings.json` ran as host commands. The working folder is one the
 *   agent can write to, and a hook passes none of sponge's tool policy or approvals.
 * Excluding only the user's file would leave the second open, so all three sources are off. What the
 *   user loses on purpose: their hooks, permission rules, `env`, extra folders and personal `CLAUDE.md`
 *   no longer apply to sponge runs. Sign-in is not a settings file and keeps working. `claude` also stops
 *   reading the working folder's `CLAUDE.md` itself.
 *
 * **Why `language` is set, and why to the empty string.** `claude` reads the user's own Claude Code
 * settings, and a `language` there becomes an instruction of its own in every run. The reply language
 * then has a second source sponge neither reads nor writes: with `language` set to Korean there, an
 * English-configured sponge answered in Korean, and one-shot summaries drifted to Korean whatever the
 * conversation was in (2026-10-13 TC-HARN-15). The empty string overrides that key and switches the
 * instruction off, leaving the language line of sponge's system prompt as the only source. Putting
 * sponge's own language here instead was measured and rejected twice. The model reads it as a rule that
 * outranks the user: on 2026-10-15 it refused "answer in English" outright ("this assistant is set up
 * to reply in Korean"), switching in 1 of 4 runs and holding the requested language in 0 of 12 later
 * turns, against 9 of 12 with the empty string (2026-10-13: 3 of 6 against 6 of 6). It also pins
 * one-shot summaries to the configured language rather than the conversation's. `null` does not switch it off. With the settings files off
 * this override no longer has a user value to beat; it stays because the meaning of `--setting-sources`
 * belongs to the CLI version, and a version that ignored it would otherwise reopen the language leak.
 *
 * **Why one value.** Whether `claude` merges two `--settings` flags or lets the last one win is not
 * something this code may guess at: if it is the latter, the sandbox block would vanish silently.
 *
 * **Why every read is denied, with or without a kernel value** (T-2236). The CLI expands `@path` in the prompt by reading
 * the file itself, outside sponge's tools and approvals; a `Read(path)` deny rule is what it checks first. The kernel's own
 * rules do not cover that: a seal that holds a reopening is never emitted as a permission rule
 * (`sandbox-claude-settings.ts`), and a one-shot call has no kernel value at all. Nothing is lost, since the native `Read`
 * is off anyway and sponge's tools and the pictures they return do not pass this rule (measured 2026-12-24, claude 2.1.357).
 * The second layer is the switch in `claude-cli-env.ts`; TC-CC-27 checks each one alone.
 *
 * The rest of this comment is about the kernel boundary.
 *
 * Does **not** wrap `claude` in sandbox-exec. Claude Code ships its own OS kernel sandbox,
 * so wrapping would nest sandboxes, which is a fragile area.
 * It steers through settings instead. The cwd is not decided here: `AttemptInput.workingDir`
 * (the project directory) decides it regardless of kernel presence (2026-09-24 project-fs-boundary D-A1).
 * However, when a session-less one-shot call (`toolsDisabled`) arrives without `workingDir`,
 * `_run` gives it the fixed empty folder the assembly made (`oneshotWorkFolder`). A call left with no folder
 * is refused before anything is spawned (T-2314), so neither the gateway's own cwd nor the home folder ever
 * becomes the work scope.
 *
 * ⚠️ **Takes `KernelSandbox`, not `SandboxSpec`** (2026-09-18). After the two-axis split, path
 * boundaries are computed on every platform, but this provider **delegates to another runtime's
 * kernel sandbox**, and the `/usr/bin/sandbox-exec` our availability detection looks at is the same
 * mechanism as that side's macOS backend. If we changed it to pass only the path boundary as settings,
 * on non-macOS it would receive `failIfUnavailable: true`, and the `claude` startup itself would fail.
 * So the availability gate is kept.
 *
 * `failIfUnavailable` is **always true** (2026-09-26 kernelless-exec-retire). If a kernel is handed over
 * but claude cannot engage it, startup fails instead of running unisolated.
 *
 * As a result, a claudecode path with no kernel value (Windows, or Linux without bubblewrap or `socat`) has no
 * kernel second line inside the CLI. It is not unguarded: native tools are off (`--tools ""`), so tool calls still
 * go through sponge's own MCP tools and their policy gates.
 *
 * Both kernels are passed on — Linux only when `socat` was found (`claudeSandboxSkipReason`). A Linux kernel value
 * first meant only that sponge's own shell could be wrapped in bubblewrap (T-026 design D8); how Claude Code's own
 * Linux sandbox (also bubblewrap) behaves under these settings was measured separately on 2026-11-23 (Claude Code
 * 2.1.330, root and an unprivileged user, the owner's and a scheduled run's settings). The first measurement found
 * startup different from macOS: without `socat` the CLI refuses to start, and with a scheduled run's settings every
 * Bash call failed because a write-denied path inside another write-denied folder needs a mount point bubblewrap
 * cannot create there. With nested write denials left out (`sandbox-claude-settings.ts`) and the `socat` gate here,
 * the second measurement matched macOS on all five counts — startup, reads, writes, the gateway-port network rule and
 * the refused escape. Two differences remain that do not change the boundary: a refused read reads "No such file or
 * directory" rather than "Operation not permitted", and in a session whose home is read-denied a write to the home
 * lands in a throwaway tmpfs instead of failing — nothing reaches the disk. Outside domains were refused as well;
 * that has not been measured on macOS.
 */
export function buildSettingsArgs(kernel: KernelSandbox | undefined): string[] {
  const sandbox =
    kernel !== undefined && claudeSandboxSkipReason(kernel) === undefined
      ? claudeSandboxSettings(normalizeSandboxSpec(kernel.spec), true)
      : undefined;
  const permissions = { deny: [...(sandbox?.permissions.deny ?? []), CLAUDE_DENY_EVERY_READ] };
  return ["--setting-sources", "", "--settings", JSON.stringify({ ...sandbox, permissions, language: "" })];
}

/**
 * Why a kernel value is not handed to Claude Code's sandbox even though the kernel exists, or `undefined` when nothing
 * stands in the way. Claude Code's Linux sandbox refuses to start at all without `socat` (2026-11-23, T-176 F-2 —
 * `claudeCodeSandboxNeedsSocat` in `KERNEL_CAPABILITIES`), so a Linux kernel without it gets no sandbox settings and the run goes on — the same reason the gate keeps non-macOS
 * startup working — while the caller logs the missing second line.
 */
export function claudeSandboxSkipReason(kernel: KernelSandbox | undefined): string | undefined {
  if (kernel === undefined || !KERNEL_CAPABILITIES[kernel.backend].claudeCodeSandboxNeedsSocat) return undefined;
  // Only the Linux kernel value carries helper paths; a backend without them has no `socat` found.
  const socat = kernel.backend === "linux-bwrap" ? kernel.tools.socat : undefined;
  if (socat !== undefined) return undefined;
  return "socat not found — Claude Code's Linux sandbox needs it, so its kernel settings are not passed (e.g. `sudo apt install socat`)";
}

/**
 * The CLI session flags of a run: a new session under a known id, or the continuation of one. A one-shot
 * call (no plan) keeps no session at all: without the flag the CLI would still write a record under an id
 * sponge never learns, so no session end could remove it (T-1882) — the web search call does the same.
 */
function cliSessionArgs(plan: CliSessionPlan | undefined): string[] {
  if (!plan) return ["--no-session-persistence"];
  return plan.mode === "resume" ? ["--resume", plan.id] : ["--session-id", plan.id];
}

/**
 * A resumed run that failed before the CLI's `init` event — the CLI could not load the session (measured:
 * `No conversation found with session ID`, result `error_during_execution`, no init). Internal to this
 * file: `_run` answers it with one flat retry and it never leaves the executor.
 */
class ResumeFailedBeforeInit extends Error {}

/** The CLI said that the request with the user's PDF was refused (T-2410). Internal like the above: `execute` runs the turn without it. */
class TurnPdfRefused extends Error {}

/** Notes that the leading block is not user speech (moved from system instructions to the user message). */
const PROJECT_CONTEXT_NOTE = MODEL_COPY.results.claudecode.projectContextNote;

/**
 * The system prompt of a one-shot call (`toolsDisabled`) that brings none of its own (T-1928). Without
 * `--system-prompt` the CLI uses its own default prompt — an agent working in its working folder — and with or
 * without one it appends an environment block naming that folder and whether it is a git repository. The
 * one-shot call runs in the empty `state/cli-work/oneshot` folder and gets a conversation as `Human:`/
 * `Assistant:` turns, so the model took that environment for the conversation's own: a `/compact` summary of a
 * conversation about a script listed "working directory: …/cli-work/oneshot (not a git repository)" under the
 * conversation's files (TC-CC-25, 2026-12-08). Replaying that run's own summary call with claude 2.1.339:
 * cc-haiku 8/8 with no system prompt, 0/20 with this one; cc-sonnet 0/6 with it. The sentence about the
 * environment details carries the effect — a role alone still leaked 2/6, and quoting the conversation as
 * tagged material under the default prompt leaked 6/6. Every one-shot caller goes through here (compaction,
 * distillation, daily summary, structure proposal, project name, profile check), so all leave the agent frame.
 */
const ONESHOT_SYSTEM_PROMPT = MODEL_COPY.messages.claudecodeOneshot.systemPrompt;

export class ClaudeCodeAttemptExecutor {
  private readonly credentialMonitor: CredentialScanner | undefined;
  private readonly logger: StructuredLogger | undefined;
  private readonly text: ReturnType<typeof claudecodeText>;
  private readonly mcp: ClaudeCodeMcpOptions;
  private readonly usageAggregator: UsageAggregator | undefined;
  private readonly onContextWindow: ((model: string, contextWindow: number) => void) | undefined;
  /**
   * The CLI session each conversation's last successful run left (`cli-session.ts`), one entry per store
   * key, or the mark that the run's session was removed for a picture. Memory only: the executor lives as long as
   * the Gateway, and losing it costs one uncached turn.
   */
  private readonly cliSessions = new Map<string, CliSessionState>();
  /**
   * Every CLI session id a conversation run passed (`--session-id` or `--resume`), per store key.
   * Removed when the session ends or the Gateway stops (T-1878). An id leaves
   * this list when its files were already removed for a picture, or when the CLI said it has no such session.
   */
  private readonly startedSessions = new Map<string, Set<string>>();
  /**
   * The CLI sessions being removed, from the moment they leave `startedSessions` until their files are gone (T-2278), so
   * a stop that comes meanwhile still sees them. Whoever takes an entry out logs what became of it: the session end or
   * the picture's run once its removal is done, or the stop, which empties the list.
   */
  private readonly removals = new Set<CliSessionRemoval>();
  /**
   * The running `claude` processes that keep a CLI session, each with its session id. A session can have two for a
   * moment: one let go and still ending, and the one resumed in its place. Both may write the record.
   */
  private readonly liveClis = new Map<CliProcess, string>();
  /** The Gateway is stopping: no CLI starts any more, and every removal is the stop's. */
  private stopping = false;
  private readonly childFilesDir: string;
  private readonly cliProjectsDir: string | undefined;
  private readonly cliTempDir: string | undefined;
  /** The one-shot folder and its watch (T-1884); undefined without the folder. */
  private readonly oneshotWorkFolder: EmptyFolderWatch | undefined;
  /** The processes kept between a conversation's turns (T-1918); undefined when `warmIdleMs` was not passed. */
  private readonly warm: WarmCliProcesses | undefined;
  /** Whether `claudecode.sandbox.skipped` was logged: the reason holds for the gateway's life, so once is enough. */
  private sandboxSkipLogged = false;

  constructor(options: ClaudeCodeExecutorOptions) {
    this.text = claudecodeText(options.locale);
    this.credentialMonitor = options.credentialMonitor;
    this.logger = options.logger;
    this.mcp = options.mcp;
    this.usageAggregator = options.usageAggregator;
    this.onContextWindow = options.onContextWindow;
    this.childFilesDir = options.childFilesDir;
    this.cliProjectsDir = options.cliProjectsDir;
    this.cliTempDir = options.cliTempDir;
    this.oneshotWorkFolder = options.oneshotWorkFolder;
    this.warm =
      options.warmIdleMs !== undefined
        ? new WarmCliProcesses({ idleMs: options.warmIdleMs, ...(options.logger ? { logger: options.logger } : {}) })
        : undefined;
    options.sessionEnds?.register({
      endSession: (sessionKey) => this.endSession(sessionKey),
      endAll: () => this.endAll(),
      endAllNow: () => this.endAllNow(),
    });
  }

  /**
   * Removes the CLI sessions started for the key and forgets them, along with the record a next turn would continue.
   * The list is taken at once, so a run that starts on the key afterwards (the seat's new conversation) keeps its own
   * session. Never rejects; each outcome is logged.
   */
  async endSession(sessionKey: StoreSessionKey): Promise<void> {
    const removals = this.takeStarted(sessionKey);
    this.cliSessions.delete(sessionKey);
    // The kept process is killed first, so the files are removed only once it has exited (the wait below).
    await this.warm?.discard(sessionKey, "session-end");
    for (const removal of removals) await this.discardSession(removal, "session-end");
  }

  /**
   * Removes every CLI session still tracked or being removed: the Gateway is stopping (`session-ends.ts`). Waits for all
   * the CLIs together and kills the ones still running, then removes everything in one pass (`discardCliSessionsSync`,
   * T-2276). A record removed under a running CLI came back in 2 of 7 tries (measured 2026-12-25, claude 2.1.358, T-2278).
   */
  async endAll(): Promise<void> {
    this.beginStop();
    await this.warm?.discardAll("shutdown");
    await waitAtMost(this.exitsOfRemovals(), CLI_EXIT_WAIT_ON_SHUTDOWN_MS);
    this.killRemaining();
    await waitAtMost(this.exitsOfRemovals(), CLI_KILLED_WAIT_MS);
    this.endAllNow();
  }

  /**
   * Removes what `endAll` has not removed yet, without waiting for anything: a CLI still running is killed first. Only ids
   * sponge itself passed are looked for. Each outcome is logged as at a session end, and `claudecode.session.shutdown_left`
   * says how many sessions may be left: not removed, or removed under a CLI that could not be killed. Nothing looks for
   * them again once this process is gone.
   */
  endAllNow(): void {
    this.beginStop();
    const unkillable = this.killRemaining();
    // By id: two runs can be removing one session (a session end during a run that was sent a picture).
    const sessions = new Map<string, { readonly sessionKey: string; removing: boolean }>();
    for (const { cliSessionId, sessionKey, removing } of this.removals) {
      const same = sessions.get(cliSessionId);
      sessions.set(cliSessionId, { sessionKey, removing: removing || same?.removing === true });
    }
    this.removals.clear();
    if (sessions.size === 0) return;
    let left = 0;
    const outcomes = discardCliSessionsSync({ projectsDir: this.cliProjectsDir, tempDir: this.cliTempDir }, [...sessions.keys()]);
    for (const { cliSessionId, record, temp } of outcomes) {
      const session = sessions.get(cliSessionId);
      if (!session) continue;
      const { sessionKey } = session;
      if (temp && !temp.ok) this.logDiscardFailed(sessionKey, "shutdown", "temp-remove-failed", temp.error ?? temp.reason);
      if (record) {
        // The removal this stop overtook may have removed the files already: finding none is then no failure.
        const overtook = session.removing && !record.ok && record.reason === "not-found";
        this.logDiscardOutcome(overtook ? { ok: true, removed: 0 } : record, sessionKey, "shutdown", temp?.ok ? temp.removed : 0);
      } else {
        this.logDiscardFailed(sessionKey, "shutdown", "projects-dir-unknown");
      }
      // A record that was not found is warned about above, but nothing is known to be left of it.
      const recordLeft = !record || (!record.ok && record.reason !== "not-found");
      if (recordLeft || (temp && !temp.ok) || unkillable.has(cliSessionId)) left += 1;
    }
    if (left > 0) this.logger?.warn("claudecode.session.shutdown_left", { left, total: sessions.size });
  }

  /** From here on no CLI starts, and every session still tracked is the stop's to remove. */
  private beginStop(): void {
    this.stopping = true;
    for (const sessionKey of [...this.startedSessions.keys()]) this.takeStarted(sessionKey);
    this.cliSessions.clear();
  }

  /**
   * Sends SIGKILL to each running CLI of the sessions being removed, and returns the ids of those it could not be sent
   * to. Each CLI is one child this executor spawned; nothing else is signalled.
   */
  private killRemaining(): ReadonlySet<string> {
    const { killed, unkillable } = this.killClis(new Set([...this.removals].map((r) => r.cliSessionId)));
    if (killed > 0) this.logger?.warn("claudecode.session.shutdown_killed", { killed });
    return unkillable;
  }

  /** Sends SIGKILL to each running CLI of these session ids: how many it reached, and the ids it could not be sent to. */
  private killClis(ids: ReadonlySet<string>): { readonly killed: number; readonly unkillable: ReadonlySet<string> } {
    const unkillable = new Set<string>();
    let killed = 0;
    for (const [proc, cliSessionId] of this.liveClis) {
      if (!ids.has(cliSessionId)) continue;
      const outcome = proc.forceKill();
      if (outcome === "killed") killed += 1;
      else if (outcome === "failed") unkillable.add(cliSessionId);
    }
    return { killed, unkillable };
  }

  /** Resolves once every CLI running now under the session id is gone. */
  private async exitsOf(cliSessionId: string): Promise<void> {
    await Promise.all([...this.liveClis].filter(([, id]) => id === cliSessionId).map(([proc]) => proc.exited));
  }

  private async exitsOfRemovals(): Promise<void> {
    await Promise.all([...this.removals].map((r) => this.exitsOf(r.cliSessionId)));
  }

  /** Moves the key's tracked sessions to `removals`, in one step: a stop sees each of them in one place or the other. */
  private takeStarted(sessionKey: string): readonly CliSessionRemoval[] {
    const started = [...(this.startedSessions.get(sessionKey) ?? [])];
    this.startedSessions.delete(sessionKey);
    return started.map((cliSessionId) => this.beginRemoval(cliSessionId, sessionKey));
  }

  private beginRemoval(cliSessionId: string, sessionKey: string): CliSessionRemoval {
    const removal: CliSessionRemoval = { cliSessionId, sessionKey, removing: false };
    this.removals.add(removal);
    return removal;
  }

  /** Notes that a process runs under the id for the key, so the session's end or the stop removes its files. */
  private trackStarted(sessionKey: string, cliSessionId: string): void {
    // The stop has the id already (tracked with the spawn), and nothing looks here after it.
    if (this.stopping) return;
    let started = this.startedSessions.get(sessionKey);
    if (!started) {
      started = new Set();
      this.startedSessions.set(sessionKey, started);
    }
    started.add(cliSessionId);
  }

  private untrackStarted(sessionKey: string, cliSessionId: string): void {
    const started = this.startedSessions.get(sessionKey);
    if (!started) return;
    started.delete(cliSessionId);
    if (started.size === 0) this.startedSessions.delete(sessionKey);
  }

  readonly execute: AttemptExecutor = async (input: AttemptInput): Promise<AttemptOutput> => {
    const onChunk = buildAttemptOnChunk(input, {
      provider: "claudecode",
      granularity: "block",
      model: stripProviderModelPrefix(input.model),
      credentialMonitor: this.credentialMonitor,
      logger: this.logger,
      usageAggregator: this.usageAggregator,
    });
    try {
      return await this._run(input, onChunk);
    } catch (e) {
      if (!(e instanceof TurnPdfRefused)) throw e;
      if (input.abortSignal.aborted) throw new DOMException("Run aborted", "AbortError");
      this.logger?.warn("provider.pdf_refused", {
        provider: "claudecode", model: stripProviderModelPrefix(input.model), sessionKey: input.sessionKey, ...refusalForLog(e),
      });
      // The refused run's CLI session is removed by now, so this one starts fresh. What was sent is reported once per attempt.
      const { onPromptSent: _reported, ...rest } = withoutTurnPdf(input, "refused-this-time");
      return this._run(rest, onChunk);
    }
  };

  private async _run(
    input: AttemptInput,
    onChunk: ((text: string) => void) | undefined,
  ): Promise<AttemptOutput> {
    const { abortSignal } = input;

    // The folder the CLI starts in, settled before anything is deleted, reported or made. Never the gateway's own:
    // that would mix its repository and CLAUDE.md into the call (2026-10-12 F-1, T-2314). A session-less one-shot
    // call (`toolsDisabled`) skips the session assembly that fills `workingDir` and takes the fixed empty one (T-1884).
    const oneshotFolder = input.toolsDisabled === true && !input.workingDir ? this.oneshotWorkFolder : undefined;
    const workingDir = input.workingDir || oneshotFolder?.dir;
    if (!workingDir) {
      throw new Error(
        input.toolsDisabled === true
          ? "claudecode one-shot call has no working folder: the executor was built without oneshotWorkFolder"
          : "claudecode call has no working folder: workingDir is missing",
      );
    }

    // Variable parts (memory, daily log, todo, session context) go at the head of the prompt, not into the
    // system prompt. `--system-prompt` is one block, so a change at its end (the daily log is updated every
    // run) misses the stable cache. In the user message, stable + tool schema hit the cache and only the
    // changing part is written.
    const variable = input.systemContext?.variable?.trim();
    const contextBlock = variable
      ? `<project_context>\n${PROJECT_CONTEXT_NOTE}\n\n${variable}\n</project_context>`
      : undefined;
    // history + this turn → flat Human/Assistant prompt. The history ends before this turn (`AttemptInput.history`).
    const lines: string[] = [];
    if (contextBlock) lines.push(contextBlock);
    for (const entry of input.history) {
      lines.push(`${entry.role === "user" ? "Human" : "Assistant"}: ${entry.content}`);
    }
    lines.push(`Human: ${input.turn}`);
    const flatPrompt = lines.join("\n\n");
    // A resumed CLI session already holds the earlier turns (their old context blocks included), so only
    // this turn's context block and the turn itself are sent. The context block is sent every turn: memory
    // and todo change between turns, and the old blocks are read back from the cache cheaply.
    const resumePrompt = contextBlock ? `${contextBlock}\n\n${input.turn}` : input.turn;

    // A one-shot call (`toolsDisabled`) shares the conversation's store key, so it neither reads nor
    // replaces that conversation's CLI session record: one summary must not cost the next turn its cache.
    const conversation = input.toolsDisabled !== true;
    const sessionInput: CliSessionInput = {
      sessionId: input.sessionId,
      workingDir,
      history: input.history,
    };
    let plan: CliSessionPlan | undefined;
    if (conversation) {
      plan = planCliSession(this.cliSessions.get(input.sessionKey), sessionInput, randomUUID());
      // Only a successful run writes the record back, so a failed or aborted run leaves none: its CLI
      // session may hold a half-finished turn that sponge's transcript does not have.
      this.cliSessions.delete(input.sessionKey);
      // Both outcomes are logged, so the share of continued turns can be counted from real use (T-1862).
      if (plan.mode === "resume") {
        this.logger?.info("claudecode.session.resume", { sessionKey: input.sessionKey });
      } else if (plan.reason !== "no-record") {
        this.logger?.info("claudecode.session.fresh", { sessionKey: input.sessionKey, reason: plan.reason });
      }
    }
    const promptFor = (p: CliSessionPlan | undefined) => (p?.mode === "resume" ? resumePrompt : flatPrompt);

    // Strip the cc-* prefix to extract the actual model name
    const model = stripProviderModelPrefix(input.model);

    const effectiveSystemPrompt =
      input.systemContext?.stable || (input.toolsDisabled === true ? ONESHOT_SYSTEM_PROMPT : undefined);
    // The value itself, not the temp file path: that file is deleted when the process ends (the run, or a kept process's life). What is reported is
    // what goes to stdin first — on a resume, this turn only. Reported once per attempt: the flat resend
    // after a failed resume is visible through `claudecode.session.resume_failed` instead.
    const pictures = input.pictures ?? [];
    const { pdf } = input;
    const attaches = pictures.length > 0 || pdf !== undefined;
    const reportedPrompt = [
      ...(pdf !== undefined ? [pdfStandIn(pdf.data)] : []),
      ...pictures.map((p) => pictureStandIn(p.mimeType, p.data)),
      promptFor(plan),
    ].join("\n");
    input.onPromptSent?.({ kind: "prompt", systemPrompt: effectiveSystemPrompt, prompt: reportedPrompt });
    const skipReason = claudeSandboxSkipReason(input.kernel);
    if (skipReason !== undefined && !this.sandboxSkipLogged) {
      this.sandboxSkipLogged = true;
      this.logger?.warn("claudecode.sandbox.skipped", { reason: skipReason });
    }
    const settingsArgs = buildSettingsArgs(input.kernel);

    // A conversation seat keeps its `claude` process between turns (T-1918); scheduled runs, sub-agents and
    // one-shot calls have no next turn to keep it for.
    if (plan && this.warm && isConversationSeat(input.sessionKey)) {
      return this._runWarm(input, onChunk, this.warm, {
        plan, promptFor, sessionInput, model, systemPrompt: effectiveSystemPrompt, settingsArgs, workingDir,
      });
    }

    const { systemArgs, cleanup } = await this._buildSystemPromptArgs(effectiveSystemPrompt);
    const mcp = await this._buildMcpArgs(input.sessionKey, input.toolsDisabled === true);
    // One entry per spawn that ran under a known CLI session id (a one-shot call has none and keeps no session).
    const spawned: { readonly cliSessionId: string; readonly trace: SpawnTrace }[] = [];
    try {
      const runWith = (p: CliSessionPlan | undefined): Promise<AttemptOutput> => {
        if (!this.mayStart(abortSignal)) return Promise.reject(new DOMException("Run aborted", "AbortError"));
        const trace: SpawnTrace = { pictureSent: false };
        const proc = this._startCli(model, [...systemArgs, ...settingsArgs, ...mcp.args, ...cliSessionArgs(p)], workingDir, attaches);
        if (p) {
          spawned.push({ cliSessionId: p.id, trace });
          this.trackCli(proc, input.sessionKey, p.id);
        }
        return this._runTurn(proc, attaches ? stdinUserLine(promptFor(p), pictures, pdf) : promptFor(p), {
          ...this.turnCallbacks(input, onChunk),
          model, workingDir, isolation: mcp.isolation, trace, sendsPictures: attaches, sendsPdf: pdf !== undefined,
          resuming: p?.mode === "resume", keepProcess: false,
        });
      };
      let output: AttemptOutput;
      try {
        output = await runWith(plan);
      } catch (e) {
        if (!(e instanceof ResumeFailedBeforeInit)) throw e;
        // The CLI has no session under that id, so there is nothing to remove for it later — not even a picture sent
        // with the turn: it stops before keeping one (measured 2026-12-24).
        if (plan) this.untrackStarted(input.sessionKey, plan.id);
        spawned.pop();
        // The CLI no longer has the session (its files were removed, or another machine's home): a cache
        // optimization must not fail the conversation, so the turn runs once more as a flat new session.
        this.logger?.warn("claudecode.session.resume_failed", {
          sessionKey: input.sessionKey,
          error: e.message.slice(0, 300),
        });
        plan = { mode: "fresh", id: randomUUID(), reason: "no-record" };
        output = await runWith(plan);
      }
      // An empty answer is a run that ended without one; continuing its CLI session is not worth the risk.
      // A session a picture was sent to is removed below, so there is nothing to continue either.
      if (plan && output.cutOff !== "empty" && !spawned.some((s) => s.trace.pictureSent)) {
        this.cliSessions.set(input.sessionKey, recordAfterSuccess(plan.id, sessionInput));
      }
      return output;
    } finally {
      await cleanup();
      await mcp.cleanup();
      // Kept, not removed: one fixed folder means one CLI `projects` folder (T-1884). Only checked for entries.
      await oneshotFolder?.check(this.logger);
      await this.discardPictured(input.sessionKey, spawned);
    }
  }

  /**
   * A conversation turn on a kept `claude` process (T-1918). The kept process is used again only when the plan
   * resumes the very CLI session it runs and its launch arguments are unchanged (`configKey`): sponge's transcript is
   * the record, so wherever `planCliSession` would not continue, the process is let go and a new one is spawned with
   * this turn's plan (a resume, when there is a record). A turn that did not end cleanly lets its process go — the
   * CLI's copy may hold a half-written answer sponge's record lacks. The tool token and temp files live as long as the
   * process and are released when it is let go.
   */
  private async _runWarm(
    input: AttemptInput,
    onChunk: ((text: string) => void) | undefined,
    warm: WarmCliProcesses,
    w: WarmRun,
  ): Promise<AttemptOutput> {
    const key = input.sessionKey;
    const configKey = warmConfigKey(w.model, w.systemPrompt, w.settingsArgs, w.workingDir);
    const { pictures = [], pdf } = input;
    let plan = w.plan;
    let current: WarmCliEntry | undefined;
    const taken = warm.take(key);
    if (taken) {
      const mismatch = warmMismatch(taken, plan, configKey);
      if (mismatch === undefined) {
        current = taken;
        this.logger?.info("claudecode.warm.reuse", { sessionKey: key });
      } else {
        await warm.letGo(key, taken, mismatch);
      }
    }
    const reused = current !== undefined;
    const spawned: { readonly cliSessionId: string; readonly trace: SpawnTrace }[] = [];
    const runOn = (entry: WarmCliEntry, p: CliSessionPlan, spawnedNow: boolean): Promise<AttemptOutput> => {
      const trace: SpawnTrace = { pictureSent: false };
      spawned.push({ cliSessionId: p.id, trace });
      this.trackStarted(key, p.id);
      return this._runTurn(entry.process, stdinUserLine(w.promptFor(p), pictures, pdf), {
        ...this.turnCallbacks(input, onChunk),
        model: w.model, workingDir: w.workingDir, isolation: "mcp", trace,
        sendsPictures: pictures.length > 0 || pdf !== undefined, sendsPdf: pdf !== undefined,
        resuming: spawnedNow && p.mode === "resume", keepProcess: true,
      });
    };
    let kept = false;
    try {
      let output: AttemptOutput;
      try {
        current ??= await this._spawnWarm(input, w, plan, configKey);
        output = await runOn(current, plan, !reused);
      } catch (e) {
        if (!(e instanceof ResumeFailedBeforeInit)) throw e;
        this.untrackStarted(key, plan.id);
        spawned.pop(); // Nothing was kept under that id, as in `_run`.
        this.logger?.warn("claudecode.session.resume_failed", { sessionKey: key, error: e.message.slice(0, 300) });
        if (current) await warm.letGo(key, current, "turn-cut");
        current = undefined;
        plan = { mode: "fresh", id: randomUUID(), reason: "no-record" };
        current = await this._spawnWarm(input, w, plan, configKey);
        output = await runOn(current, plan, true);
      }
      if (output.cutOff !== "empty" && !spawned.some((s) => s.trace.pictureSent)) {
        this.cliSessions.set(key, recordAfterSuccess(plan.id, w.sessionInput));
        await warm.keep(key, current);
        kept = true;
      }
      return output;
    } finally {
      if (!kept && current) {
        await warm.letGo(key, current, spawned.some((s) => s.trace.pictureSent) ? "picture" : "turn-cut");
      }
      await this.discardPictured(key, spawned);
    }
  }

  /** Spawns a process to keep for the conversation, with its own tool token and temp files. */
  private async _spawnWarm(
    input: AttemptInput,
    w: WarmRun,
    plan: CliSessionPlan,
    configKey: string,
  ): Promise<WarmCliEntry> {
    if (!this.mayStart(input.abortSignal)) throw new DOMException("Run aborted", "AbortError");
    const { systemArgs, cleanup } = await this._buildSystemPromptArgs(w.systemPrompt);
    const mcp = await this._buildMcpArgs(input.sessionKey, false);
    const release = async (): Promise<void> => {
      await cleanup();
      await mcp.cleanup();
    };
    // Asked again after the waits above, in the same step as the spawn (T-2278).
    if (!this.mayStart(input.abortSignal)) {
      await release();
      throw new DOMException("Run aborted", "AbortError");
    }
    const proc = this._startCli(w.model, [...systemArgs, ...w.settingsArgs, ...mcp.args, ...cliSessionArgs(plan)], w.workingDir, true);
    this.trackCli(proc, input.sessionKey, plan.id);
    return { process: proc, cliSessionId: plan.id, configKey, release };
  }

  /**
   * Whether a CLI may be spawned now: not for a run aborted before the start, nor once the Gateway is stopping — the stop
   * has listed the sessions to remove, and a later one would stay for good. Asked with no `await` before the spawn.
   */
  private mayStart(abortSignal: AbortSignal): boolean {
    return !abortSignal.aborted && !this.stopping;
  }

  /** Notes a process just spawned under a CLI session id, in the same step as the spawn, until it is gone. */
  private trackCli(proc: CliProcess, sessionKey: string, cliSessionId: string): void {
    this.trackStarted(sessionKey, cliSessionId);
    this.liveClis.set(proc, cliSessionId);
    void proc.exited.then(() => this.liveClis.delete(proc));
  }

  /** The callbacks and identity every turn reads with. */
  private turnCallbacks(input: AttemptInput, onChunk: ((text: string) => void) | undefined) {
    return {
      onChunk,
      onToolCall: input.onToolCall,
      onToolResult: input.onToolResult,
      abortSignal: input.abortSignal,
      sessionKey: input.sessionKey,
      usageModel: input.model,
    };
  }

  /**
   * Success, failure and abort alike: a picture sent in this run is in the CLI's files whatever became of the run, so
   * its session is removed once its process has exited (T-1869), and the next turn starts fresh.
   */
  private async discardPictured(
    sessionKey: string,
    spawned: ReadonlyArray<{ readonly cliSessionId: string; readonly trace: SpawnTrace }>,
  ): Promise<void> {
    const pictured = spawned.filter((s) => s.trace.pictureSent);
    if (pictured.length === 0) return;
    this.cliSessions.set(sessionKey, { discarded: "picture" });
    // The stop has taken over every session, this run's included.
    if (this.stopping) return;
    // Removed here, so the session's end does not try again. All at once: a stop during the waits sees every one.
    const removals = pictured.map((s) => {
      this.untrackStarted(sessionKey, s.cliSessionId);
      return this.beginRemoval(s.cliSessionId, sessionKey);
    });
    for (const removal of removals) await this.discardSession(removal, "picture");
  }

  /**
   * Removes one CLI session — its record and its temporary files, each whatever became of the other — once its process
   * is gone, and logs what happened. A CLI still running after `CLI_EXIT_WAIT_MS` is killed first and waited for up to
   * `CLI_KILLED_WAIT_MS`: a record removed under it was written again (7 of 7 while it ran a tool, measured 2026-12-25,
   * claude 2.1.358, T-2280). As in the stop, the files are removed even if that fails, and a CLI that could not be
   * signalled is then warned about. The one path for a picture (T-1869) and a session end (T-1878); a shutdown removes
   * all at once (`endAllNow`), the ones waiting here included: then this removes nothing and logs no outcome. Never
   * throws: the run's answer or the end has already happened, and a cleanup failure must not replace it. The log carries
   * no path — the session is traced by `sessionKey`; `cause` says why it was removed.
   */
  private async discardSession(removal: CliSessionRemoval, cause: DiscardReason): Promise<void> {
    const { cliSessionId, sessionKey } = removal;
    await waitAtMost(this.exitsOf(cliSessionId), CLI_EXIT_WAIT_MS);
    if (this.stopping) return;
    const { killed, unkillable } = this.killClis(new Set([cliSessionId]));
    if (killed > 0) this.logger?.warn("claudecode.session.discard_killed", { sessionKey, cause, killed });
    await waitAtMost(this.exitsOf(cliSessionId), CLI_KILLED_WAIT_MS);
    if (this.stopping) return;
    removal.removing = true;
    const temp = await this.discardTempFiles(cliSessionId);
    const record = await this.discardRecord(cliSessionId);
    // The stop took it over meanwhile and has logged it.
    if (!this.removals.delete(removal)) return;
    if (!temp.ok) this.logDiscardFailed(sessionKey, cause, "temp-remove-failed", temp.error ?? temp.reason);
    if (record) this.logDiscardOutcome(record, sessionKey, cause, temp.ok ? temp.removed : 0);
    else this.logDiscardFailed(sessionKey, cause, "projects-dir-unknown");
    if (unkillable.has(cliSessionId)) this.logger?.warn("claudecode.session.discard_left", { sessionKey, cause });
  }

  /** Removes the session's record; undefined when the projects folder is not known. Never throws. */
  private async discardRecord(cliSessionId: string): Promise<CliSessionDiscardOutcome | undefined> {
    if (this.cliProjectsDir === undefined) return undefined;
    try {
      return await discardCliSessionFiles(this.cliProjectsDir, cliSessionId);
    } catch (err) {
      return { ok: false, reason: "remove-failed", error: errorCode(err) ?? "unknown" };
    }
  }

  /** Logs what became of a session's record; `tempRemoved` is how many of its temporary entries went. */
  private logDiscardOutcome(
    outcome: CliSessionDiscardOutcome,
    sessionKey: string,
    cause: DiscardReason,
    tempRemoved: number,
  ): void {
    if (outcome.ok) {
      this.logger?.info("claudecode.session.discarded", { sessionKey, reason: cause, removed: outcome.removed + tempRemoved });
    } else {
      this.logDiscardFailed(sessionKey, cause, outcome.reason, outcome.error);
    }
  }

  private logDiscardFailed(sessionKey: string, cause: DiscardReason, reason: string, error?: string): void {
    this.logger?.warn("claudecode.session.discard_failed", {
      sessionKey,
      cause,
      reason,
      ...(error !== undefined ? { error: error.slice(0, 300) } : {}),
    });
  }

  /** Removes the session's temporary files, if their folder is known. Never throws. */
  private async discardTempFiles(cliSessionId: string): Promise<CliSessionDiscardOutcome> {
    if (this.cliTempDir === undefined) return { ok: true, removed: 0 };
    try {
      return await discardCliTempFiles(this.cliTempDir, cliSessionId);
    } catch (err) {
      return { ok: false, reason: "remove-failed", error: errorCode(err) ?? "unknown" };
    }
  }

  /**
   * Builds the per-run mcp-config and the native-tools-off arguments.
   *
   * Sending the token in the config header makes **the token the session credential**: the server
   * reverse-resolves the session from the token, so no separate session identification plumbing is needed.
   * The token lives as long as the process — the run, or a kept process's life (T-1918) — and is revoked in `cleanup`.
   *
   * `--tools ""` (`nativeToolsOffArgs`) is the first line of defense. It relies on the CLI's meaning of that
   * flag, so the `init` event verifies whether isolation holds (`_runTurn` receives the `isolation` mode).
   */
  private async _buildMcpArgs(
    sessionKey: string,
    toolsDisabled: boolean,
  ): Promise<{ args: string[]; isolation: ToolIsolationMode; cleanup: () => Promise<void> }> {
    // An attempt where the caller declared "run without tools" (`AttemptInput.toolsDisabled`).
    //
    // **This does not turn verification off; it creates a state in which verification passes.** Declaring
    // zero servers makes the MCP connection check in `checkToolIsolation` pass trivially, since there is no
    // server to fail. Native tools are blocked and zero tools are advertised, so the isolation check passes
    // too. Yet if a future CLI stops honoring `--tools ""` and a native tool leaks, it **still aborts**.
    // Turning it off with `enforced:false` would also turn off that watch, so that path is not taken.
    //
    // Not issuing a token is the key to this branch. On one-shot paths whose key has no session in the
    // registry, such as compaction summaries (`project:<id>:compaction`), issuing a token would make the server fail
    // to reverse-resolve the session, reject it with `no_session`, and that would itself abort the run.
    if (toolsDisabled) {
      // An empty config plus `--strict-mcp-config` also blocks user-global MCP settings from leaking in.
      const configPath = await this.writeMcpConfig({ mcpServers: {} });
      return {
        args: [
          "--mcp-config", configPath,
          "--strict-mcp-config",
          ...nativeToolsOffArgs(),
        ],
        isolation: "none",
        cleanup: async () => {
          await removeTempFile(configPath, this.logger);
        },
      };
    }

    const token = this.mcp.issueToken(sessionKey);
    const config = {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          type: "http",
          url: `http://127.0.0.1:${String(this.mcp.port)}/mcp`,
          headers: { "x-sponge-token": token },
        },
      },
    };
    const configPath = await this.writeMcpConfig(config);

    const revoke = this.mcp.revokeToken;
    return {
      args: [
        "--mcp-config", configPath,
        "--strict-mcp-config",
        // Availability filter: turns every native tool off, leaving only the sponge MCP tools advertised.
        ...nativeToolsOffArgs(),
        // Permission allowance, a **different axis** from the above. `-p` is non-interactive and has no
        // approval surface, so without allowance MCP calls fail with "you haven't granted it yet"
        // (found in the 2026-08-09 round-trip verification, a point the unit tests could not reach).
        // It is allowed per server; the only target is the sponge server, whose tools all pass sponge policy,
        // so opening it broadly here does not weaken the boundary.
        "--allowedTools", MCP_SERVER_ALLOW_TOKEN,
      ],
      isolation: "mcp",
      cleanup: async () => {
        revoke(token);
        await removeTempFile(configPath, this.logger);
      },
    };
  }

  /** Writes the config `claude` starts its MCP servers from, where no session can change it (`child-files.ts`). */
  private writeMcpConfig(config: { readonly mcpServers: Record<string, unknown> }): Promise<string> {
    return writeChildFile(this.childFilesDir, `sponge-mcp-${randomUUID()}.json`, JSON.stringify(config));
  }

  private async _buildSystemPromptArgs(
    systemPrompt: string | undefined,
  ): Promise<{ systemArgs: string[]; cleanup: () => Promise<void> }> {
    if (!systemPrompt) return { systemArgs: [], cleanup: async () => {} };

    if (Buffer.byteLength(systemPrompt, "utf8") <= SYSTEM_PROMPT_INLINE_LIMIT) {
      return { systemArgs: ["--system-prompt", systemPrompt], cleanup: async () => {} };
    }

    const tmpPath = await writeChildFile(this.childFilesDir, `sponge-sp-${randomUUID()}.txt`, systemPrompt);
    return {
      systemArgs: ["--system-prompt-file", tmpPath],
      cleanup: async () => {
        await removeTempFile(tmpPath, this.logger);
      },
    };
  }

  /** Spawns a `claude` process with the run's arguments; the caller sets its listener right away. */
  private _startCli(model: string, launchArgs: string[], workingDir: string, streamInput: boolean): CliProcess {
    return new CliProcess({
      args: [
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--model", model,
        // A kept process reads one stream-json user line per turn from stdin, which stays open between turns; a process
        // used once reads such a line only when the turn has pictures or a PDF, which plain text cannot carry.
        ...(streamInput ? ["--input-format", "stream-json"] : []),
        ...launchArgs,
      ],
      // sponge's secrets stay out: the CLI signs in on its own and reaches sponge tools over MCP with
      // a per-process token, so it needs none of them, and its native Bash must not see them.
      env: withMcpToolTimeout(claudeCliEnv()),
      cwd: workingDir,
    });
  }

  /**
   * Reads one turn from a `claude` process: writes `stdin` (and closes it for a process used once), then turns the
   * stdout lines into chunks, tool events, usage and the result until the turn's `result` line. Every turn gets its own
   * stream gate, so each turn's own `init` is checked before anything the model produced in it passes (T-1918).
   *
   * A process used once keeps its listener to the end, so a callback that throws after the result is still logged. A
   * kept process (`turn.keepProcess`) stops listening once the turn settles: anything it writes before the next turn
   * goes to its owner as an idle event.
   */
  private _runTurn(proc: CliProcess, stdin: string, turn: TurnRead): Promise<AttemptOutput> {
    const {
      abortSignal, sessionKey, model, usageModel, isolation, trace, onChunk, onToolCall, onToolResult, workingDir,
      resuming, keepProcess, sendsPictures, sendsPdf,
    } = turn;
    return new Promise<AttemptOutput>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        proc.kill();
        settle(() => reject(new DOMException("Run aborted", "AbortError")));
      };
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        // The signal can outlive this process (it spans the run); a later abort must not reach a finished child.
        abortSignal.removeEventListener("abort", onAbort);
        if (keepProcess) proc.listen(undefined);
        fn();
      };
      // Every stdout line passes this gate before it is handled: nothing the model produced leaves this turn
      // before a valid `init`, and nothing at all does once the gate has stopped it. It cannot undo a command
      // `claude` ran before `init` (the limit is described in `claude-stream-gate.ts`).
      const gate = createClaudeStreamGate((init) => this.checkToolIsolation(init, isolation));
      // A resumed run that fails before `init` never reached the model: it is marked so `_run` can retry it flat.
      // A run the gate stopped did produce output or a bad `init`, so that rejection does not go through here.
      const fail = (err: Error) =>
        settle(() => reject(resuming && gate.isWaiting() ? new ResumeFailedBeforeInit(err.message) : err));

      // Track pending tool calls so we can emit tool.done on next assistant turn
      const pendingToolIds: string[] = [];
      // id → tool name, kept until the call is answered so a call the CLI never answered can be named in the log.
      const pendingToolNames = new Map<string, string>();
      // Context occupancy of the last API call (input + cache read/write), for the auto-compaction decision.
      // `result.usage` sums **all calls** in the turn, so a turn that used tools inflates occupancy.
      // Per-call values live only in assistant `message.usage`, so the last one is used (2026-09-29 F-4).
      let lastCallOccupied: number | undefined;
      // The text streamed so far, and the outlet for the current model turn's text. A tool result starts the next turn,
      // so only text after one gets a break (T-1995): blocks of one message, and an answer the CLI continues after
      // the output limit, follow each other without a tool result and stay joined.
      // What was streamed is also what the run returns (T-1998), so it is kept whether or not anyone listens.
      let streamedText = "";
      let turnStart = 0;
      // Where the last turn that has text starts in it (T-2002), up to the turn before the current one.
      let lastStart: number | undefined;
      // The last text block the model wrote, to tell whether `result` repeats a text that was streamed already.
      let lastBlock = "";
      const openTurnText = () => {
        lastStart = lastTextStart(streamedText, turnStart, lastStart);
        turnStart = streamedText.length;
        return streamTurnText(streamedText, (text) => {
          streamedText += text;
          onChunk?.(text);
        });
      };
      let onText = openTurnText();
      // Lines that are not a JSON record are skipped (the CLI can mix non-JSON text into its stream; a JSON
      // `null` or array is dropped the same way, T-712), but the first one per turn is logged so a broken
      // stream is visible. Only reason and length are logged: a line can carry conversation.
      let unparseableLogged = false;
      // Whether the model wrote anything in this turn: a request refused after that is not refused for the PDF.
      let modelWrote = false;
      // The turn runs again without the PDF, so what the CLI still says on its own before it dies must not reach the user.
      let pdfRefused = false;

      // Line handlers run from EventEmitter callbacks, so an exception thrown by a caller callback
      // (credential monitor in the chunk wrapper, tool subscribers) would become an uncaughtException and
      // leave this Promise pending with the child still running. Turn it back into a run error instead.
      const onLine = (line: string) => {
        try {
          handleLine(line);
        } catch (e) {
          proc.kill();
          // After the turn has already settled, `settle` drops the rejection; leave a trace so the throw is not lost.
          if (settled) {
            this.logger?.warn("claudecode.executor.late-callback-error", {
              sessionKey,
              error: e instanceof Error ? e.message : String(e),
            });
          }
          settle(() => reject(e));
        }
      };
      const handleLine = (line: string) => {
        if (pdfRefused) return;
        const parsed = parseJsonRecord(line);
        if (!parsed.ok) {
          if (!unparseableLogged) {
            unparseableLogged = true;
            this.logger?.warn("claudecode.stream.unparseable_line", { reason: parsed.reason, length: line.length });
          }
          return;
        }
        const msg = parsed.value;

        const verdict = gate.read(msg);
        if (verdict.kind === "drop") return;
        if (verdict.kind === "stop") {
          proc.kill();
          const failure = this.gateFailure(verdict.stop, isolation, sessionKey);
          settle(() => reject(new Error(failure)));
          return;
        }

        // A line the CLI wrote itself for a failed call is not the model's answer (T-1991): no chunk, no first-token
        // time, no context occupancy. It does not end the run either — the CLI may call again and succeed; the
        // `result` line (or the process's end) decides that and carries the reason the user is told. When the run
        // recovers, this log is the only trace of the failure.
        const cliError = claudeCliErrorText(msg);
        if (cliError !== undefined) {
          this.logger?.warn("claudecode.stream.cli_error", { sessionKey, error: cliError.slice(0, 300) });
          if (sendsPdf && !modelWrote && isClaudeRefusedRequest(msg)) {
            pdfRefused = true;
            proc.kill();
            settle(() => reject(new TurnPdfRefused(cliError)));
          }
          return;
        }

        if (msg["type"] === "assistant") {
          modelWrote = true;
          const occupied = occupancyOf(asRecord(msg["message"])?.["usage"]);
          if (occupied !== undefined) lastCallOccupied = occupied;
          const content = asRecord(msg["message"])?.["content"];
          if (Array.isArray(content)) {
            for (const block of content.filter(isRecord)) {
              if (block["type"] === "text" && typeof block["text"] === "string") {
                lastBlock = block["text"];
                onText(lastBlock);
              } else if (block["type"] === "thinking") {
                // What the model wrote before a tool call can arrive as a thinking block instead of a text one, and
                // the run then drops it (T-2012). Only its length is logged, to count how often that happens; the
                // text is conversation. A blank block is the model's reasoning, which the CLI sends without its text.
                const thinkingText = block["thinking"];
                if (typeof thinkingText === "string" && thinkingText.trim() !== "") {
                  this.logger?.info("claudecode.stream.thinking_text", { sessionKey, model, length: thinkingText.length });
                }
              } else if (block["type"] === "tool_use") {
                const id = typeof block["id"] === "string" ? block["id"] : randomUUID();
                // The display/aggregation name drops the sponge MCP prefix. Isolation (checkToolIsolation)
                // checks the `init` event's advertisedTools separately, so stripping here has no effect.
                const name = stripMcpPrefix(typeof block["name"] === "string" ? block["name"] : "tool");
                // Same validation as the other four executors: if safety differed per provider,
                // the same event (odd tool arguments) would be caught by one and slip through another.
                const parsedInput = parseToolCallInput(block["input"] ?? {});
                if (!parsedInput.ok) {
                  this.logger?.warn("claudecode.executor.tool-args-invalid", {
                    toolName: name,
                    reason: parsedInput.reason,
                  });
                }
                const toolInput = parsedInput.ok ? parsedInput.input : {};
                onToolCall?.(id, name, toolInput);
                pendingToolIds.push(id);
                pendingToolNames.set(id, name);
              }
            }
          }
        } else if (msg["type"] === "user") {
          // tool_result blocks carry the actual tool output
          const content = asRecord(msg["message"])?.["content"];
          if (Array.isArray(content)) {
            for (const block of content.filter(isRecord)) {
              if (block["type"] === "tool_result") {
                onText = openTurnText();
                // A picture in a tool result is kept by the CLI in its session files (measured 2026-12-04:
                // `tool-results/` and base64 in the session record), so the run's end removes that session.
                if (hasImageBlock(block["content"])) trace.pictureSent = true;
                const toolUseId = typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : "";
                const isError = block["is_error"] === true;
                const output = extractBlockContent(block["content"]);
                if (pendingToolIds.includes(toolUseId)) {
                  pendingToolIds.splice(pendingToolIds.indexOf(toolUseId), 1);
                  onToolResult?.(toolUseId, output, isError);
                  pendingToolNames.delete(toolUseId);
                }
              }
            }
          }
        } else if (msg["type"] === "result") {
          // A call the CLI never answered is not reported through `onToolResult`: an empty result would be
          // recorded as a tool that printed nothing. The runtime still holds it as started and, once this
          // attempt returns or throws, records it as cut off with the reason it alone knows (T-1280).
          const unfinished = pendingToolIds.splice(0);
          if (unfinished.length > 0) {
            this.logger?.warn("claudecode.executor.tools-unfinished", {
              toolNames: unfinished.map((id) => pendingToolNames.get(id) ?? "tool"),
              sessionKey,
            });
          }
          for (const id of unfinished) pendingToolNames.delete(id);
          if (!isClaudeSuccessResult({ is_error: msg["is_error"], subtype: msg["subtype"] })) {
            fail(failureOfResult(msg, this.text.runFailed(String(msg["result"] ?? "unknown error"))));
          } else {
            // An alias (`sonnet`) is resolved by the CLI to the latest model; the real model ID
            // appears only in `modelUsage` keys, so log it when it differs from the request.
            const resolvedModels = Object.keys(asRecord(msg["modelUsage"]) ?? {});
            if (resolvedModels.length > 0 && !resolvedModels.includes(model)) {
              this.logger?.info("claudecode.model.resolved", { requested: model, resolved: resolvedModels, sessionKey });
            }
            const learnedWindow = pickContextWindowFromUsage(msg["modelUsage"], usageModel);
            if (learnedWindow !== undefined) this.onContextWindow?.(usageModel, learnedWindow);
            // `result.usage` covers this turn only, in a kept process as well (measured 2026-12-07, T-1917).
            const resultUsage = asRecord(msg["usage"]);
            const totalIn = typeof resultUsage?.["input_tokens"] === "number" ? resultUsage["input_tokens"] : 0;
            const totalOut = typeof resultUsage?.["output_tokens"] === "number" ? resultUsage["output_tokens"] : 0;
            const cacheReadTokens = numberField(resultUsage, "cache_read_input_tokens");
            const cacheWriteTokens = numberField(resultUsage, "cache_creation_input_tokens");
            if (this.usageAggregator) {
              // The model name keeps the `cc-` prefix as is (aggregated by the requested model ID).
              recordTokenUsage(this.usageAggregator, {
                sessionKey,
                model: usageModel,
                inputTokens: totalIn,
                outputTokens: totalOut,
                cacheReadTokens,
                cacheWriteTokens,
              });
            }
            const lastText = String(msg["result"] ?? "");
            // The CLI gives no per-turn stop reason; a successful run whose final text is blank ended
            // without an answer, which is reported as cut rather than completed silently.
            const empty = lastText.trim() === "";
            const nothingStreamed = streamedText.trim() === "";
            // Earlier text is on the screen but the last turn streamed nothing though the CLI has its text: stream it
            // now, unless it repeats the text written before the tools. With nothing streamed at all no chunk is made
            // up at the end: it would be timed as the first token, and the answer event shows the text.
            const lastTurnSilent = streamedText.slice(turnStart).trim() === "";
            if (!empty && !nothingStreamed && lastTurnSilent && lastText.trim() !== lastBlock.trim()) {
              onText(lastText);
            }
            if (empty) this.logger?.warn("claudecode.executor.empty", { sessionKey, model });
            const start = lastTextStart(streamedText, turnStart, lastStart);
            settle(() =>
              resolve({
                assistantText: nothingStreamed ? lastText : streamedText,
                ...(start !== undefined ? { lastTextStart: start } : {}),
                ...(empty ? { cutOff: "empty" as const } : {}),
                usage: hasReportedUsage({ inputTokens: totalIn, outputTokens: totalOut, cacheReadTokens, cacheWriteTokens })
                  ? {
                      inputTokens: totalIn,
                      outputTokens: totalOut,
                      model,
                      ...(lastCallOccupied !== undefined ? { contextOccupiedTokens: lastCallOccupied } : {}),
                      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
                    }
                  : undefined,
              }),
            );
          }
        }
      };

      proc.listen({
        line: onLine,
        error: (err) =>
          settle(() => {
            if (!isNotFound(err)) return reject(err);
            // A missing cwd also surfaces as ENOENT from spawn, so tell the two causes apart.
            if (!existsSync(workingDir)) {
              return reject(new Error(fillTemplate(this.text.workingDirMissing, { dir: workingDir })));
            }
            reject(new Error(this.text.cliNotFound));
          }),
        close: (code) => {
          if (code !== 0) {
            fail(new Error(this.text.exitedUnexpectedly(String(code), proc.stderrTail.trim())));
            return;
          }
          if (!settled) {
            // Exit 0 with no `result` line: the run's outcome is unknown, so it fails instead of waiting forever.
            this.logger?.warn("claudecode.executor.no-result", { sessionKey, model });
            fail(new Error(this.text.endedWithoutResult(proc.stderrTail.trim())));
          }
        },
        inputError: (e) => {
          fail(e);
        },
      });

      // An abort that came before the start fires no event, so without this check the CLI would run to the end.
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener("abort", onAbort, { once: true });
      // Before the write: the CLI keeps a copy of what it reads whatever becomes of the turn.
      if (sendsPictures) trace.pictureSent = true;
      proc.write(stdin);
      if (!keepProcess) proc.endInput();
    });
  }

  /**
   * The user-facing reason for a run the stream gate stopped. A failed isolation check already has its own
   * message and log; the other causes mean the check could not be made, and are logged here. Only the cause is
   * logged: the line itself can carry conversation.
   */
  private gateFailure(stop: ClaudeGateStop<string>, isolation: ToolIsolationMode, sessionKey: string): string {
    if (stop.cause === "init-rejected") return stop.failure;
    this.logger?.error("claudecode.tool_isolation.unverified", { isolation, reason: stop.cause, sessionKey });
    return this.text.initUnverified;
  }

  /**
   * Verifies via the `init` event that tool isolation actually holds. Returns the violation reason string,
   * or undefined if it is normal. The stream gate calls it, only for a valid `init`.
   *
   * **Why it is needed**: the first line of defense (`--tools ""`) relies on what the CLI makes of that
   * flag. If a CLI version stops honoring it, native tools are advertised and executed as-is, and those
   * calls do not pass through sponge policy, scanning, or hooks, **with no signal at all**. The deny list
   * this replaced went stale that way six times.
   *
   * So instead of trusting the argument, we **check the result**. If any advertised tool is not a sponge
   * MCP one, the run itself is aborted, so it fails closed even when the first defense breaks.
   *
   * An MCP connection failure is also an abort reason. If the MCP dies while native tools are blocked, the
   * session has zero tools, and that is not safe but silently useless.
   */
  private checkToolIsolation(
    init: ClaudeInit,
    isolation: ToolIsolationMode,
  ): string | undefined {
    const advertisedTools = init.tools;

    // A run declared "run without tools" (`AttemptInput.toolsDisabled`). Zero tools is the **intended**
    // state. It is the opposite of the `"mcp"` mode, where zero means MCP is dead, so the same check cannot
    // be used. So it requires exactly zero: if `--tools ""` stops working and a native tool
    // leaks, that call would not pass through sponge policy, scanning, or hooks, so it aborts here. It does
    // not turn verification off; only **what is verified** changes.
    if (isolation === "none") {
      if (advertisedTools.length > 0) {
        this.logger?.error("claudecode.tool_isolation.violated", {
          isolation,
          advertisedCount: advertisedTools.length,
          leaked: advertisedTools.slice(0, 20),
        });
        return this.text.toolsExposedInToollessRun;
      }
      return undefined;
    }

    const servers: readonly unknown[] = Array.isArray(init.mcp_servers) ? init.mcp_servers : [];

    // `needs-auth` means the claude CLI recorded sponge MCP as needing auth in the global
    // `mcp-needs-auth-cache.json`.
    // Do not merge it with `failed`; expose the cause and recovery path. (The D1 invariant now blocks
    // new pollution, but this code remains the only way out for users polluted in the past.)
    const needsAuth = servers.filter((s) => asRecord(s)?.["status"] === "needs-auth");
    if (needsAuth.length > 0) {
      this.logger?.error("claudecode.mcp.needs_auth", {
        servers: needsAuth.map((s) => asRecord(s)?.["name"]),
      });
      return this.text.mcpNeedsAuth;
    }

    // An array entry counts as not connected too, so this asks for any object, not only a record.
    const failed = servers.filter(
      (s) => typeof s === "object" && s !== null && asRecord(s)?.["status"] !== "connected",
    );
    if (failed.length > 0) {
      this.logger?.warn("claudecode.mcp.connect_failed", {
        servers: failed.map((s) => asRecord(s)?.["name"]),
      });
      return this.text.mcpConnectFailed;
    }

    // The server is connected but has zero tools: the session registry is missing, so the degraded
    // passthrough ran (`getSessionToolContext` returns an empty registry). The generic "tools were exposed"
    // message of `isolatesToSpongeTools([])` does not fit, so a dedicated message is used. The run still
    // aborts here.
    if (advertisedTools.length === 0) {
      this.logger?.warn("claudecode.mcp.degraded_session", {});
      return this.text.noSpongeTools;
    }

    if (!isolatesToSpongeTools(advertisedTools)) {
      const leaked = advertisedTools.filter((name) => !name.startsWith(`mcp__${MCP_SERVER_NAME}__`));
      this.logger?.error("claudecode.tool_isolation.violated", {
        advertisedCount: advertisedTools.length,
        leakedCount: leaked.length,
        // The names are generated by the CLI, not user data; they are needed to diagnose a stale list.
        leaked: leaked.slice(0, 20),
      });
      return this.text.foreignToolsExposed;
    }
    return undefined;
  }
}

/**
 * Raises the claude CLI's MCP tool call limit (default 60 seconds), `MCP_TOOL_TIMEOUT` in milliseconds.
 *
 * Past the limit, the CLI tells the model "timed out after 60s", but **the tool keeps running to completion**
 * (measured 2026-09-30: `project_distill` finished at 72 seconds, yet the model said
 * it "did not work due to a timeout"). That output contradicts the actual result, so a long-running tool
 * (distill makes an LLM call per chunk) cannot be reported honestly under the default. A value the user
 * set explicitly is respected.
 */
export const MCP_TOOL_TIMEOUT_MS = 20 * 60 * 1000;

export function withMcpToolTimeout(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env["MCP_TOOL_TIMEOUT"] ? env : { ...env, MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) };
}

function numberField(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = obj?.[key];
  return typeof value === "number" ? value : undefined;
}

/**
 * `message.usage` of a stream-json assistant message gives the context occupancy of that call.
 * If `input_tokens` is absent, nothing is judged (`undefined`). Filling a missing value with 0 would make
 * the compaction decision read it as "plenty of room."
 */
function occupancyOf(usage: unknown): number | undefined {
  const u = asRecord(usage);
  if (u === undefined) return undefined;
  const input = numberField(u, "input_tokens");
  if (input === undefined) return undefined;
  return callOccupancy({
    inputTokens: input,
    cacheReadTokens: numberField(u, "cache_read_input_tokens"),
    cacheWriteTokens: numberField(u, "cache_creation_input_tokens"),
  });
}

/** Whether the key is a conversation seat (an owner's, a group's or another person's chat), whose process is kept. */
function isConversationSeat(sessionKey: string): boolean {
  const kind = sessionKindOf(sessionKey);
  return kind === "main" || kind === "other";
}

/**
 * Fingerprint of the launch arguments a kept process was spawned with and a turn must share to use it: the model, the
 * system prompt, the settings (sandbox and permissions) and the working folder. The tool connection is the process's
 * own and is left out. Hashing the whole settings value, rather than naming fields, keeps a new setting from slipping by.
 */
function warmConfigKey(
  model: string,
  systemPrompt: string | undefined,
  settingsArgs: readonly string[],
  workingDir: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([model, systemPrompt ?? null, settingsArgs, workingDir]))
    .digest("hex");
}

/** Why a kept process cannot take this turn, or undefined when it can. */
function warmMismatch(entry: WarmCliEntry, plan: CliSessionPlan, configKey: string): WarmDiscardReason | undefined {
  if (plan.mode !== "resume") return "plan-fresh";
  if (plan.id !== entry.cliSessionId) return "session-mismatch";
  if (entry.configKey !== configKey) return "config-changed";
  if (entry.process.hasClosed) return "exited";
  return undefined;
}

/**
 * One turn as a stream-json user line (the shape measured in T-1917). With the user's pictures the content is blocks,
 * pictures before the text as in the Anthropic API path (T-2232); so with the PDF (T-2410).
 */
function stdinUserLine(prompt: string, pictures: readonly TurnPicture[], pdf: TurnPdf | undefined): string {
  const content =
    pictures.length === 0 && pdf === undefined
      ? prompt
      : [
          ...(pdf !== undefined ? [{ type: "document", source: { type: "base64", media_type: PDF_MIME_TYPE, data: pdf.data } }] : []),
          ...pictures.map((p) => ({ type: "image", source: { type: "base64", media_type: p.mimeType, data: p.data } })),
          { type: "text", text: prompt },
        ];
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}
