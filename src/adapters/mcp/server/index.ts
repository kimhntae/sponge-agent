/**
 * adapters/mcp/server/index.ts
 *
 * Exposes sponge `ToolRegistry` over MCP (Streamable HTTP), the plumbing that takes tool control
 * back from claudecode.
 *
 * **Why it is needed**: `claude -p` runs tools inside a subprocess, so sponge's policy, scan, hook,
 * and permission gates were all bypassed (only 1 of the 8 cross-cutting concerns was reached).
 * MCP is the **only bidirectional channel inside the loop** that the CLI offers, so when a tool call
 * comes back here, execution takes the existing `executeToolCall` path and all those axes are
 * restored at once.
 *
 * Four design decisions:
 * - **Low-level `Server` API**. The high-level `McpServer` requires zod, but sponge uses TypeBox
 *   and zod is not a direct dependency. The low-level API takes JSON Schema as-is (verified 2026-08-09).
 * - **Prefix normalization happens at this single point.** Claude Code calls tools as `mcp__sponge__bash`,
 *   but sponge policy matches only internal names, so without stripping the prefix every match fails
 *   and the call **silently passes through**. Its inverse lives here too: the `{{tool:x}}` placeholders in
 *   tool descriptions, schemas, results and refusals are filled with `spongeMcpToolName`, the only name this
 *   model can call (T-1181).
 * - **Results are cut by sponge only** (T-2193). The CLI measures every MCP text result again: over 50,000 characters it
 *   saves the result under `~/.claude/projects/…/tool-results/` and gives the model the path and the first 2 KB
 *   (measured 2026-12-23, claude 2.1.357; over 100,000 an error with the path). That file is outside what a session may
 *   read, so the model was refused and told the user about it instead of answering — a 50,000-character `web_fetch`
 *   did this in 4 of 4 runs. So every advertised tool declares the longest text sponge sends
 *   (`TOOL_RESULT_TEXT_MAX_CHARS`) in the `_meta` field the CLI documents for it; `MAX_MCP_OUTPUT_TOKENS` does not move
 *   the 50,000. A result with a picture is not covered: the CLI's token limit still holds (`core/browser/screen-walk.ts`).
 * - **Fixed 127.0.0.1 binding.** This endpoint is a surface that can execute every sponge tool.
 */
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { ToolRegistry } from "../../../contracts/tools/registry.js";
import type { AttemptInput } from "../../../contracts/execution.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { MCP_SERVER_NAME, spongeMcpToolName, stripMcpPrefix } from "../../../core/mcp/tool-name.js";
import { emptyToolRegistry } from "../../../core/tools/empty-registry.js";
import {
  executeToolCall,
  listToolsForModel,
  type ExecutorDeps,
  type ToolOutcome,
} from "../../providers/_common/tool-executor.js";
import { TOOL_RESULT_TEXT_MAX_CHARS } from "../../providers/_common/tool-result-truncator.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { SessionTokenRegistry } from "./session-tokens.js";
import type { CommandLaneRegistry } from "../../../core/concurrency/command-lane.js";

/** Never expose externally: this endpoint can execute every sponge tool. */
const BIND_HOST = "127.0.0.1";
const TOKEN_HEADER = "x-sponge-token";
/** The CLI's documented per-tool limit for a text result, in characters; it accepts at most 500,000. */
const MAX_RESULT_SIZE_META = "anthropic/maxResultSizeChars";

/**
 * The most tool calls one claudecode run may make — the counterpart of the API loop's turn limit, kept here
 * so it does not depend on a CLI flag. It counts calls, not turns (parallel calls each count), so it is set
 * well above the API loop's 40 turns: a runaway guard, not a budget.
 */
export const MCP_MAX_TOOL_CALLS_PER_RUN = 100;

/**
 * Session context needed to execute tools: the registry plus the policy decision inputs.
 *
 * `degraded` means "the token is valid, but the session has no registry." Rejecting with 4xx here
 * would poison the global `mcp-needs-auth-cache.json` of the `claude` CLI, so the request passes
 * auth with an empty registry (0 tools means nothing can run). `delegateToolCall` refuses
 * immediately on this flag.
 */
export type McpSessionContext =
  | { readonly registry: ToolRegistry; readonly attemptInput: AttemptInput; readonly degraded?: false }
  | { readonly registry: ToolRegistry; readonly degraded: true };

/**
 * Process-level security dependencies used by the funnel (the output of `createSecurityBundle`).
 * `toolRegistry` is per session, so it is not stored here; it comes from the context at request time.
 */
export type McpSecurityDeps = Omit<ExecutorDeps, "toolRegistry">;

export type McpToolServerOptions = {
  readonly tokens: SessionTokenRegistry;
  /**
   * Execution context of the session the token points to. If absent, that session cannot run (fail-closed).
   * `abortSignal` is passed per request, so tools stop too when the client disconnects.
   */
  readonly resolveSession: (
    sessionKey: string,
    abortSignal: AbortSignal,
  ) => McpSessionContext | undefined;
  /**
   * Required: these are what make the funnel below a funnel (policy, hook, injection scan). Until
   * 2026-10-19 this was optional with the note "assembly must always pass it" — the type now says so.
   */
  readonly deps: McpSecurityDeps;
  /**
   * The lanes that run one run's bash calls one at a time (lane name: the run's token). The write watch keeps one
   * "before the command" copy per run, which holds only when a run's bash calls do not overlap — the API loop runs
   * a turn's calls one at a time, and the claudecode CLI may send them at once. The assembly makes it (one per
   * Gateway) and hands it in, apart from the session lanes: a run waiting on its own session lane would deadlock.
   */
  readonly bashLanes: Pick<CommandLaneRegistry, "enqueue">;
  readonly logger?: StructuredLogger;
  /** 0 means an arbitrary port. Read the actual port from the value returned by `start()`. */
  readonly port?: number;
};

export type RunningMcpToolServer = {
  readonly port: number;
  close(): Promise<void>;
};

/**
 * Delegates the tool call to the **`executeToolCall` funnel**, using the internal name without the prefix.
 *
 * The funnel must always be used: calling the registry directly skips `toolPolicy`,
 * `hookRegistry`, and injection scanning entirely. The tool call would then "come back" to sponge,
 * but no policy would apply, so the MCP wiring would appear to succeed.
 * (A canary exposed this exact state during the 2026-08-09 round-trip verification.)
 *
 * Prefix normalization also happens here: sponge policy matches only internal names, so without
 * stripping, every name match fails and the result is the same.
 */
export async function delegateToolCall(
  session: McpSessionContext,
  deps: McpSecurityDeps,
  rawToolName: string,
  args: unknown,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  // Registry-less session (degraded passthrough): no tools to run and no `attemptInput`,
  // so reject here before the funnel below.
  if (session.degraded === true) {
    throw new Error("degraded MCP session (no registered tools) — tool execution refused");
  }
  const toolName = stripMcpPrefix(rawToolName);
  return executeToolCall(
    { id: `mcp-${toolName}`, name: toolName, input: args ?? {} },
    session.attemptInput,
    signal,
    { ...deps, toolRegistry: session.registry, toolName: spongeMcpToolName },
  );
}

/**
 * A bash call whose request was aborted while it waited in its run's lane: it never ran. The request is gone, so
 * nobody reads an answer — the throw only ends the handler without holding it until the earlier command ends.
 */
export class McpCallAbortedError extends Error {
  constructor() {
    super("MCP tool call aborted while waiting for the run's earlier bash call");
    this.name = "McpCallAbortedError";
  }
}

/** The tool whose calls of one run go one at a time — see `McpToolServerOptions.bashLanes`. */
const SERIAL_TOOL = "bash";

type LaneTurn<T> = { readonly ran: true; readonly value: T } | { readonly ran: false };

/**
 * Runs `call` in the token's lane. A call aborted before its turn ends at once with `McpCallAbortedError` and, when
 * its turn comes, is skipped without running. A call that has started is awaited to its end even if aborted: the
 * funnel stops the tool through the same signal, and the next call must not start while this one still runs.
 */
async function inBashLane<T>(
  lanes: Pick<CommandLaneRegistry, "enqueue">,
  token: string,
  signal: AbortSignal,
  call: () => Promise<T>,
): Promise<T> {
  let started = false;
  const turn = lanes.enqueue(token, async (): Promise<LaneTurn<T>> => {
    if (signal.aborted) return { ran: false };
    started = true;
    return { ran: true, value: await call() };
  });
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) resolve("aborted");
    else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  const first = await Promise.race([turn, aborted]);
  // Aborted before its turn: the lane entry stays behind, sees the abort and skips. Started: wait for its end.
  const result = first === "aborted" && !started ? undefined : await turn;
  if (result === undefined || !result.ran) throw new McpCallAbortedError();
  return result.value;
}

type McpTextBlock = { type: "text"; text: string };
type McpImageBlock = { type: "image"; data: string; mimeType: string };

/** The result's text always comes first; pictures, each after its notice, follow (T-1481). */
export type McpToolCallResponse = {
  content: [McpTextBlock, ...Array<McpTextBlock | McpImageBlock>];
  isError: boolean;
};

/**
 * Answers one `tools/call`: counts it against the run's limit, then delegates and replies with the
 * funnel's outcome — the same cut text and pictures the API loop sends, and `isError` so the claudecode screen shows a
 * thrown tool as failed (the CLI carries it into the stream's `tool_result.is_error`).
 *
 * A degraded session is not counted: it has no run, and `delegateToolCall` refuses it by throwing.
 * A bash call waits until the run's earlier bash call has ended, result hook included (`bashLanes`). It is counted
 * on arrival, so a call over the limit is refused without waiting. Other tools and other runs do not wait.
 */
export async function answerToolCall(
  options: Pick<McpToolServerOptions, "tokens" | "deps" | "logger" | "bashLanes">,
  token: string | undefined,
  sessionKey: string | undefined,
  session: McpSessionContext,
  rawToolName: string,
  args: unknown,
  signal: AbortSignal,
): Promise<McpToolCallResponse> {
  if (session.degraded !== true && token !== undefined) {
    const calls = options.tokens.recordToolCall(token);
    if (calls > MCP_MAX_TOOL_CALLS_PER_RUN) {
      options.logger?.warn("mcp.tool.limit", {
        tool: stripMcpPrefix(rawToolName),
        sessionKey: sessionKey ?? null,
        max: MCP_MAX_TOOL_CALLS_PER_RUN,
      });
      const text = fillTemplate(MODEL_COPY.results.claudecode.toolCallLimit, { max: MCP_MAX_TOOL_CALLS_PER_RUN });
      return { content: [{ type: "text", text }], isError: true };
    }
  }
  const delegate = () => delegateToolCall(session, options.deps, rawToolName, args, signal);
  const outcome =
    session.degraded !== true && token !== undefined && stripMcpPrefix(rawToolName) === SERIAL_TOOL
      ? await inBashLane(options.bashLanes, token, signal, delegate)
      : await delegate();
  // Pictures (T-1481) follow the text as MCP image blocks, each after its notice; the CLI hands them to the model
  // (measured 2026-12-04, claude 2.1.336: cc-haiku read the words drawn in the picture, and said it saw none without it).
  return {
    content: [
      { type: "text", text: outcome.text },
      ...outcome.pictures.flatMap((picture): Array<McpTextBlock | McpImageBlock> => [
        { type: "text", text: picture.notice },
        { type: "image", data: picture.data, mimeType: picture.mimeType },
      ]),
    ],
    isError: outcome.isError,
  };
}

export type McpAuthResult =
  | {
      readonly ok: true;
      /** Absent when the token resolves to no session (revoked or unknown). */
      readonly sessionKey: string | undefined;
      /** `session.degraded` is the one record of "passed with an empty registry". */
      readonly session: McpSessionContext;
    }
  | { readonly ok: false; readonly status: 401; readonly reason: "missing_token" };

/** Session context used for degraded passthrough: zero tools. */
const DEGRADED_SESSION: McpSessionContext = { registry: emptyToolRegistry(), degraded: true };

/**
 * Resolves the session from the token and finds that session's registry.
 *
 * **Invariant: never return 4xx for a request carrying a token that sponge issued (or once issued).**
 * The `claude` CLI reads a 401/403 from an MCP server as "OAuth login required" and poisons the global
 * `~/.claude/mcp-needs-auth-cache.json`. Then every `claude -p` on that machine never even tries to
 * connect to the sponge MCP (recovery requires deleting that file). Therefore:
 *
 * - No token header → 401. (sponge always attaches a token, so this is a probe from another local
 *   process that does not go through `claude`; it is unrelated to cache poisoning.)
 * - Token present but unresolved, or no registry → **degraded passthrough**. The registry is empty,
 *   so 0 tools can run and the fail-closed property still holds.
 */
export function authorizeMcpRequest(
  token: string | undefined,
  tokens: SessionTokenRegistry,
  resolveSession: (sessionKey: string, signal: AbortSignal) => McpSessionContext | undefined,
  abortSignal: AbortSignal,
): McpAuthResult {
  if (!token) return { ok: false, status: 401, reason: "missing_token" };
  const sessionKey = tokens.resolve(token);
  if (!sessionKey) {
    // Revoked or unknown token. Given the 127.0.0.1 binding, it was most likely one of ours.
    return { ok: true, sessionKey: undefined, session: DEGRADED_SESSION };
  }
  const session = resolveSession(sessionKey, abortSignal);
  if (!session) {
    return { ok: true, sessionKey, session: DEGRADED_SESSION };
  }
  return { ok: true, sessionKey, session };
}

function buildServer(
  options: McpToolServerOptions,
  token: string | undefined,
  sessionKey: string | undefined,
  session: McpSessionContext,
): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await listToolsForModel(session.registry, spongeMcpToolName);
    // Advertises **internal names as-is**. Claude Code adds the `mcp__sponge__` prefix.
    // If sponge also added a prefix, it would mismatch with the side that strips it. Only the text that
    // names other tools (description, schema) carries the prefixed name — that is what the model calls.
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema as { type: "object" },
        _meta: { [MAX_RESULT_SIZE_META]: TOOL_RESULT_TEXT_MAX_CHARS },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    // ★ Delegation must go through delegateToolCall, where prefix normalization lives.
    options.logger?.info("mcp.tool.call", {
      tool: stripMcpPrefix(request.params.name),
      sessionKey: sessionKey ?? null,
    });
    return answerToolCall(
      options,
      token,
      sessionKey,
      session,
      request.params.name,
      request.params.arguments,
      extra.signal,
    );
  });

  return server;
}

/**
 * Opens the MCP endpoint. Each request resolves its session from the token and delegates to that registry.
 *
 * Only a request without a token gets 401. A token that resolves to no session, or to a session with
 * no registry, passes with an empty registry (zero tools, so nothing runs) — `authorizeMcpRequest`
 * explains why a 4xx there would break the `claude` CLI.
 */
export async function startMcpToolServer(
  options: McpToolServerOptions,
): Promise<RunningMcpToolServer> {
  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res, options);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port ?? 0, BIND_HOST, () => resolve());
  });

  const address = httpServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  options.logger?.info("mcp.server.started", { port });

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      }),
  };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: McpToolServerOptions,
): Promise<void> {
  const raw = req.headers[TOKEN_HEADER];
  const token = typeof raw === "string" ? raw : undefined;
  const controller = new AbortController();
  req.on("aborted", () => controller.abort());
  const auth = authorizeMcpRequest(
    token,
    options.tokens,
    options.resolveSession,
    controller.signal,
  );
  if (!auth.ok) {
    options.logger?.warn("mcp.auth.rejected", { reason: auth.reason });
    res.writeHead(auth.status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: auth.reason }));
    return;
  }

  if (auth.session.degraded === true) {
    // Passed through without a 4xx. This blocks poisoning, but the "not normal" state must be logged.
    options.logger?.warn("mcp.auth.degraded_passthrough", {
      sessionKey: auth.sessionKey ?? null,
      tokenResolved: auth.sessionKey !== undefined,
    });
  }

  const server = buildServer(options, token, auth.sessionKey, auth.session);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

export { InMemorySessionTokenRegistry } from "./session-tokens.js";
export type { SessionTokenRegistry } from "./session-tokens.js";
export { nativeToolsOffArgs } from "./native-tools.js";
