/**
 * search-providers/claude-native.ts
 *
 * Primary `web_search` backend: if the claudecode provider is enabled, it spawns the `claude` CLI
 * as a search-only child process to use Anthropic's server-side WebSearch.
 *
 * **Unrelated to the main run's isolation**: this spawn is not the one `CliProcess` makes for `claudecode/executor.ts`
 * (the process running the main session); it shares neither `--tools ""` (native-tools.ts) nor MCP
 * wiring. The invariant required here is the opposite (see `isolatesToClaudeNativeSearch`): the advertised
 * tools are exactly `{StructuredOutput, WebSearch}`, with zero MCP servers.
 */
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { MODEL_COPY } from "../../../../contracts/model-copy/catalog.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../../../contracts/providers/descriptor.js";
import { asRecord } from "../../../../contracts/parse.js";
import type { ClaudeInit } from "../../../../contracts/providers/claude-stream.js";
import { createClaudeStreamGate, isClaudeSuccessResult } from "../../../../core/mcp/claude-stream-gate.js";
import { isolatesToClaudeNativeSearch } from "../../../../core/mcp/tool-name.js";
import { fillTemplate } from "../../../../core/text/template.js";
import { Utf8Lines } from "../../../../core/text/utf8-lines.js";
import { CLAUDE_DENY_EVERY_READ, claudeCliEnv } from "../../../../platform/config/claude-cli-env.js";
import { processSearchPath } from "../../../../platform/config/search-path.js";
import type { EmptyFolderWatch } from "../../../../platform/fs/empty-folder-watch.js";
import { resolveTrustedCommand } from "../../../../platform/process/resolve-command.js";
import {
  parseClaudeResultLine,
  parseClaudeSearchHit,
  parseClaudeStructuredResults,
  parseClaudeToolResultBlock,
  parseClaudeUserLine,
  parseClaudeWebSearchEntry,
  parseClaudeWebSearchLink,
  parseClaudeWebSearchResult,
} from "../../../../contracts/tools/web-responses.js";
import { realTimeTimer, type AwakeTimer } from "../../../../platform/clock/wake-signal.js";
import type {
  SearchAvailabilityContext,
  SearchBackend,
  SearchFailureReason,
  SearchOutcome,
  SearchRunParams,
  WebSearchConfig,
  WebSearchHit,
} from "./types.js";

const DEFAULT_MODEL = "haiku";
const DEFAULT_TIMEOUT_SECONDS = 60;

/** How the backend starts the `claude` CLI. Injected by the assembly (`web/index.ts`); tests pass a fake. */
export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: ["ignore", "pipe", "pipe"]; env: NodeJS.ProcessEnv },
) => ChildProcess;

const RESULT_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: { title: { type: "string" }, url: { type: "string" } },
        required: ["title", "url"],
      },
    },
  },
  required: ["results"],
};

function buildPrompt(params: SearchRunParams): string {
  const lines = [
    fillTemplate(MODEL_COPY.messages.claudeNativeSearch.query, { query: params.query }),
    fillTemplate(MODEL_COPY.messages.claudeNativeSearch.count, { count: params.count }),
  ];
  if (params.allowedDomains?.length) {
    lines.push(fillTemplate(MODEL_COPY.messages.claudeNativeSearch.allowedDomains, { domains: params.allowedDomains.join(", ") }));
  }
  if (params.blockedDomains?.length) {
    lines.push(fillTemplate(MODEL_COPY.messages.claudeNativeSearch.blockedDomains, { domains: params.blockedDomains.join(", ") }));
  }
  return lines.join("\n");
}

/** Collects the original link URLs from `tool_use_result.results[].content[]` of a WebSearch result. */
function collectOriginalLinks(toolUseResult: unknown, into: Map<string, true>): void {
  const result = parseClaudeWebSearchResult(toolUseResult);
  if (!result.ok) return;
  for (const rawEntry of result.value.results) {
    const entry = parseClaudeWebSearchEntry(rawEntry);
    if (!entry.ok) continue;
    for (const rawLink of entry.value.content) {
      const link = parseClaudeWebSearchLink(rawLink);
      if (link.ok) into.set(normalizeUrl(link.value.url), true);
    }
  }
}

/** Fragment and trailing slash dropped, so the same page compares equal however it was written. */
function normalizeUrl(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

/** One stream-json line as a value, or undefined for a line that is not JSON (the CLI also prints plain text). */
function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Why an `init` does not isolate this search, or undefined when it does. No `mcp_servers` means no server; one
 * that is not a list cannot be counted, so it fails instead of reading as zero.
 */
function searchIsolationFailure(init: ClaudeInit): string | undefined {
  const servers = init.mcp_servers === undefined ? [] : init.mcp_servers;
  if (!Array.isArray(servers)) return "claude-native init has an mcp_servers value that is not a list";
  if (isolatesToClaudeNativeSearch(init.tools, servers.length)) return undefined;
  return `claude-native advertised unexpected tools: ${init.tools.join(",")} (mcp servers: ${String(servers.length)})`;
}

function classifyFailure(result: unknown): { reason: SearchFailureReason; message: string } {
  const resultText = typeof result === "string" ? result : "";
  const lower = resultText.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("429")) {
    return { reason: "rate_limit", message: resultText || "rate limited" };
  }
  if (lower.includes("auth") || lower.includes("401") || lower.includes("403") || lower.includes("api key")) {
    return { reason: "auth", message: resultText || "authentication failed" };
  }
  return { reason: "unavailable", message: resultText || "claude-native run did not complete successfully" };
}

/**
 * Where a search starts and how its folder is watched: the fixed, empty folder the assembly made
 * (`DataLayout.webSearchCliWorkDir`, T-1884). Every search shares it and nothing removes it, so the CLI keeps one
 * `projects` folder for all of them, where a fresh temp folder per search left one more behind each time. Concurrent
 * searches may share it: the CLI runs with WebSearch as its only tool and reads no settings files, so it writes nothing.
 */
type WorkFolder = EmptyFolderWatch;

/** Why a backend built without a working folder cannot search: only the assembly makes one (T-1884). */
const NO_WORK_FOLDER = "claude-native has no working folder (the gateway assembly makes one); not started";

async function runClaudeNative(
  spawnFn: SpawnFn,
  timer: AwakeTimer,
  work: WorkFolder | undefined,
  params: SearchRunParams,
): Promise<SearchOutcome> {
  const model = params.cfg.claudeNative?.model?.trim() || DEFAULT_MODEL;
  const timeoutSeconds = params.cfg.claudeNative?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const prompt = buildPrompt(params);

  if (params.signal.aborted) {
    return { ok: false, reason: "unavailable", message: "aborted" };
  }
  // Not a temp folder of its own: the outcome says why, and the search moves on to the next backend in the chain.
  if (work === undefined) {
    return { ok: false, reason: "unavailable", message: NO_WORK_FOLDER };
  }

  try {
    return await new Promise<SearchOutcome>((resolve) => {
      const args = [
        "-p",
        prompt,
        "--model",
        model,
        "--tools",
        "WebSearch",
        "--allowedTools",
        "WebSearch",
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({ mcpServers: {} }),
        "--setting-sources",
        "",
        // The query can carry a stranger's `@path`, which the CLI would read by itself (`claude-cli-env.ts`).
        "--settings",
        JSON.stringify({ permissions: { deny: [CLAUDE_DENY_EVERY_READ] } }),
        "--no-session-persistence",
        "--output-format",
        "stream-json",
        "--verbose",
        "--json-schema",
        JSON.stringify(RESULT_SCHEMA),
      ];

      // An explicit env: without one the CLI would inherit every sponge secret in this process's env.
      const child = spawnFn(resolveTrustedCommand("claude", processSearchPath()), args, {
        cwd: work.dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: claudeCliEnv(),
      });

      let settled = false;
      const settle = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };

      // The abort may have fired while the process was being started; addEventListener does not re-fire an abort
      // event that already passed, so check the current state before attaching the listener.
      if (params.signal.aborted) {
        child.kill();
        settle(() => resolve({ ok: false, reason: "unavailable", message: "aborted" }));
        return;
      }

      const stdoutLines = new Utf8Lines();
      const stderrDecoder = new StringDecoder("utf8");
      let stderrTail = "";
      const originalLinks = new Map<string, true>();
      let originalLinksSeen = false;
      // The same gate as the claudecode executor: no line becomes a search result before a valid `init`.
      const gate = createClaudeStreamGate(searchIsolationFailure);

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-4000);
      });

      const readLine = (line: string): void => {
        if (!line.trim()) return;
        const msg = parseJsonLine(line);
        if (msg === undefined) return;

        const record = asRecord(msg);
        if (record === undefined) return;

        const verdict = gate.read(record);
        if (verdict.kind === "drop") return;
        if (verdict.kind === "stop") {
          child.kill();
          const { stop } = verdict;
          const message =
            stop.cause === "init-rejected" ? stop.failure : `claude-native tool isolation could not be verified: ${stop.cause}`;
          settle(() => resolve({ ok: false, reason: "bad_response", message }));
          return;
        }

        const user = parseClaudeUserLine(record);
        const final = user.ok ? undefined : parseClaudeResultLine(record);

        if (user.ok) {
          const content = user.value.message?.content ?? [];
          if (content.some((block) => parseClaudeToolResultBlock(block).ok)) {
            originalLinksSeen = true;
            collectOriginalLinks(user.value.tool_use_result, originalLinks);
          }
        } else if (final?.ok) {
          if (!isClaudeSuccessResult(final.value)) {
            const failure = classifyFailure(final.value.result);
            settle(() => resolve({ ok: false, reason: failure.reason, message: stderrTail || failure.message }));
            return;
          }

          const structured = parseClaudeStructuredResults(final.value.structured_output);
          if (!structured.ok) {
            settle(() => resolve({ ok: false, reason: "bad_response", message: "claude-native completed without structured_output.results" }));
            return;
          }

          const candidates: WebSearchHit[] = structured.value.results.flatMap((raw) => {
            const hit = parseClaudeSearchHit(raw);
            return hit.ok ? [{ title: hit.value.title, url: hit.value.url }] : [];
          });

          if (!originalLinksSeen) {
            // No WebSearch tool_result seen; cannot verify. Returns verified:false instead of failing.
            params.logger?.warn("web_search.claude_native.unverified", {});
            settle(() => resolve({ ok: true, results: candidates, verified: false }));
            return;
          }

          const verifiedResults = candidates.filter((r) => originalLinks.has(normalizeUrl(r.url)));
          const droppedCount = candidates.length - verifiedResults.length;
          if (droppedCount > 0) {
            params.logger?.warn("web_search.claude_native.dropped", { count: droppedCount });
          }
          settle(() => resolve({ ok: true, results: verifiedResults }));
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        for (const line of stdoutLines.push(chunk)) readLine(line);
      });

      child.on("error", (err) => {
        settle(() => resolve({ ok: false, reason: "unavailable", message: err.message }));
      });

      child.on("close", (code) => {
        // A complete `result` may end without a newline. A failed exit reports the exit, not that line.
        if (code === 0) readLine(stdoutLines.end());
        settle(() => resolve({ ok: false, reason: "unavailable", message: stderrTail || "claude-native process exited without a result event" }));
      });

      // Awake time (T-1236): the child is frozen with this process while the machine sleeps.
      const cancelTimeout = timer.awakeTimeout(timeoutSeconds * 1000, () => {
        child.kill();
        settle(() => resolve({ ok: false, reason: "timeout", message: `claude-native timed out after ${String(timeoutSeconds)}s` }));
      });

      params.signal.addEventListener(
        "abort",
        () => {
          cancelTimeout();
          child.kill();
          settle(() => resolve({ ok: false, reason: "unavailable", message: "aborted" }));
        },
        { once: true },
      );

      child.on("exit", () => cancelTimeout());
    });
  } finally {
    // Kept, not removed (T-1884). Only checked for entries.
    await work.check(params.logger);
  }
}

/**
 * The process spawner is injected (no module-level default), per the CLAUDE.md injection principle.
 * `workFolder` is the fixed folder every search starts in, with its watch; the assembly makes both (T-1884) — this
 * backend never makes a folder.
 * Without it (a builder outside the assembly) every search answers `unavailable` with the reason and starts nothing.
 * `timer` times the search in awake time (T-1236); without one the timeout counts wall time.
 */
export function createClaudeNativeBackend(
  spawnFn: SpawnFn,
  workFolder: WorkFolder | undefined,
  timer: AwakeTimer = realTimeTimer,
): SearchBackend {
  const work = workFolder;
  return {
    id: "claude-native",
    extraArgs: new Map(),
    nativeDomainFilter: true,
    isAvailable(_cfg: WebSearchConfig, ctx: SearchAvailabilityContext): boolean {
      return ctx.enabledProviders.has(MCP_BRIDGE_PROVIDER_ID);
    },
    run(params: SearchRunParams): Promise<SearchOutcome> {
      return runClaudeNative(spawnFn, timer, work, params);
    },
  };
}
