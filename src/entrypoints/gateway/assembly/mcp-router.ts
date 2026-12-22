/**
 * entrypoints/gateway/assembly/mcp-router.ts
 *
 * Assembly step 4 — the MCP tool server (the endpoint that forces the claudecode subprocess to use only
 * sponge tools) and the provider router. Must start before the session executor, since the router is needed
 * to create the executor.
 * Awaited cells: `sessionExecutor` (MCP `resolveSession` reads it with `get()` **when a request arrives**;
 * the session-executor assembly fills it) · Filled cells: none.
 *
 * A request arriving before the executor exists gets `undefined` from `get()`, so the MCP server answers
 * with a no-session error (same as the `?.` before the split).
 */
import { createProviderRouter } from "../../../app/bootstrap/provider-router.js";
import { PictureRefusalMemory } from "../../../adapters/providers/_common/picture-refusal.js";
import { InMemorySessionTokenRegistry, startMcpToolServer } from "../../../adapters/mcp/server/index.js";
import type { Foundation } from "./foundation.js";
import { MCP_BRIDGE_PROVIDER_ID, providerKeyEnvNames } from "../../../contracts/providers/descriptor.js";
import type { ModelCatalog } from "./model-catalog.js";
import type { GatewayCells } from "./cells.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { gatewayText } from "../gateway-text.js";
import { getDefaultClaudeCodeProjectsDir } from "../../../platform/config/default-paths.js";
import { CommandLaneRegistry } from "../../../core/concurrency/command-lane.js";
import { ClaudeCodeSessionEnds } from "../../../adapters/providers/claudecode/session-ends.js";
import { CLAUDECODE_WARM_IDLE_MS } from "../../../adapters/providers/claudecode/warm-cli-processes.js";
import { EmptyFolderWatch } from "../../../platform/fs/empty-folder-watch.js";

/** The startup warning when no provider registered, naming every provider key env var. The `[warn]` tag is a level marker, not copy. */
export function noProvidersWarning(locale: Locale): string {
  return `[warn] ${gatewayText(locale).noApiKeys(providerKeyEnvNames())}\n`;
}

export async function assembleMcpAndRouter(
  deps: Pick<
    Foundation,
    | "env"
    | "logger"
    | "injectionScan"
    | "toolPolicy"
    | "hookRegistry"
    | "credentialMonitor"
    | "usageAggregator"
    | "locale"
    | "dataLayoutPaths"
  > &
    Pick<ModelCatalog, "aliasMap" | "learnedContextWindows"> & {
      readonly profilesAccessor: Pick<ModelCatalog["profilesAccessor"], "maxOutputTokens">;
      readonly stderr: (text: string) => void;
    },
  cells: Pick<GatewayCells, "sessionExecutor">,
) {
  const {
    env,
    logger,
    locale,
    injectionScan,
    toolPolicy,
    hookRegistry,
    credentialMonitor,
    usageAggregator,
    aliasMap,
    learnedContextWindows,
    profilesAccessor,
    stderr,
    dataLayoutPaths,
  } = deps;

  // MCP tool sovereignty — the endpoint that forces the claudecode subprocess to use only sponge tools.
  //
  // Must start before sessionExecutor: the router is needed to create the executor, and the router
  // is built below. The session registry does not exist yet, so the `sessionExecutor` cell resolves it;
  // the actual lookup happens when a request arrives (= when sessionExecutor already exists).
  const mcpTokens = new InMemorySessionTokenRegistry();
  const mcpServer = await startMcpToolServer({
    tokens: mcpTokens,
    resolveSession: (sessionKey, signal) =>
      cells.sessionExecutor.get()?.getSessionToolContext(sessionKey, signal),
    // ★ Without this, tool calls only return to sponge and no policy applies at all.
    deps: {
      model: MCP_BRIDGE_PROVIDER_ID,
      toolPolicy,
      hookRegistry,
      injectionScan,
      logger: logger.child({ component: "mcp-tools" }),
    },
    // One per Gateway, apart from the session lanes: a run's bash calls go one at a time (T-1775).
    bashLanes: new CommandLaneRegistry(),
    logger: logger.child({ component: "mcp" }),
  });

  // One per Gateway: the session-end list and the shutdown remove the CLI sessions through it (T-1878).
  const claudeCodeSessions = new ClaudeCodeSessionEnds({ logger: logger.child({ component: "claudecode-sessions" }) });
  const router = createProviderRouter(env.providers, {
    locale,
    onContextWindow: (model, contextWindow) => learnedContextWindows.learn(model, contextWindow),
    maxOutputTokens: (provider, model) => profilesAccessor.maxOutputTokens(provider, model),
    // The latest sonnet, resolved live; other providers use their descriptor's fallback model.
    defaultModels: aliasMap["sonnet"] ? { anthropic: aliasMap["sonnet"] } : {},
    mcp: {
      port: mcpServer.port,
      issueToken: (sessionKey) => mcpTokens.issue(sessionKey),
      revokeToken: (token) => mcpTokens.revoke(token),
    },
    logger,
    toolPolicy,
    credentialMonitor,
    hookRegistry,
    usageAggregator,
    injectionScan,
    providerSettings: env.providerSettings,
    claudeCodeProjectsDir: getDefaultClaudeCodeProjectsDir(),
    // Made by the foundation; every one-shot call without a folder of its own starts here (T-1884). One watch per
    // Gateway: a folder found not empty is said once.
    claudeCodeOneshotFolder: new EmptyFolderWatch(dataLayoutPaths.oneshotCliWorkDir, "claudecode.oneshot_dir_not_empty"),
    claudeCodeSessions,
    // A conversation keeps its `claude` process between turns for the prompt cache's lifetime (T-1918).
    claudeCodeWarmIdleMs: CLAUDECODE_WARM_IDLE_MS,
    // One per Gateway: a model that refused pictures gets text from then on, on every route (T-1870).
    pictureRefusals: new PictureRefusalMemory(),
    // No toolRegistry — sessionAwareExecute injects it per session
  });
  // Checks the registration result, not key presence: a claudecode-only config is a valid provider config.
  if (router.providerCount === 0) {
    stderr(noProvidersWarning(locale));
  }

  return { mcpServer, router, claudeCodeSessions };
}

export type McpAndRouter = Awaited<ReturnType<typeof assembleMcpAndRouter>>;
