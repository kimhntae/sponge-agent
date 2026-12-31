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
import type { State } from "./state.js";
import type { GatewayCells } from "./cells.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { gatewayText } from "../gateway-text.js";
import { getDefaultClaudeCodeProjectsDir, getDefaultClaudeCodeTempDir } from "../../../platform/config/default-paths.js";
import { processSearchPath } from "../../../platform/config/search-path.js";
import { untrustedPathEntries } from "../../../platform/process/resolve-command.js";
import { CommandLaneRegistry } from "../../../core/concurrency/command-lane.js";
import { ClaudeCodeSessionEnds } from "../../../adapters/providers/claudecode/session-ends.js";
import { CLAUDECODE_WARM_IDLE_MS } from "../../../adapters/providers/claudecode/warm-cli-processes.js";
import { prepareChildFilesDir } from "../../../adapters/providers/claudecode/child-files.js";
import { prepareChildFilesDir as prepareLaunchFilesDir } from "../../../platform/fs/child-files-dir.js";
import { isProcessAlive } from "../../../platform/gateway/control.js";
import { GatewayPidFileUnreadableError, readGatewayPidFile } from "../../../platform/gateway/pid-file.js";
import { EmptyFolderWatch } from "../../../platform/fs/empty-folder-watch.js";

/** The startup warning when no provider registered, naming every provider key env var. The `[warn]` tag is a level marker, not copy. */
export function noProvidersWarning(locale: Locale): string {
  return `[warn] ${gatewayText(locale).noApiKeys(providerKeyEnvNames())}\n`;
}

/**
 * Whether the pid file names a live process other than this one. Claiming the port would not answer this: it keeps out
 * a second Gateway on the same port only, and one on another port may run on the same data folder. A pid file that may
 * not be read counts as another Gateway.
 */
function anotherGatewayAlive(pidPath: string): boolean {
  try {
    const pid = readGatewayPidFile(pidPath);
    return pid !== undefined && pid !== process.pid && isProcessAlive(pid);
  } catch (error) {
    if (error instanceof GatewayPidFileUnreadableError) return true;
    throw error;
  }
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
    Pick<ModelCatalog, "aliasMap" | "learnedContextWindows"> &
    Partial<Pick<Foundation, "secretSources">> &
    Pick<State, "sandboxAvailability"> & {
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
    sandboxAvailability,
    secretSources,
  } = deps;

  // Before the MCP server starts, so a refusal here leaves no open socket behind.
  const otherGatewayAlive = anotherGatewayAlive(dataLayoutPaths.gatewayPidFile);
  prepareChildFilesDir({
    dir: dataLayoutPaths.cliFilesDir,
    create: env.providers[MCP_BRIDGE_PROVIDER_ID] !== undefined,
    otherGatewayAlive,
    logger,
  });
  // The same for the files of the Linux shell sandbox (T-2367). No shell starts before this: the session executor is
  // assembled later.
  prepareLaunchFilesDir({
    dir: dataLayoutPaths.sandboxFilesDir,
    create: sandboxAvailability.kind === "available" && sandboxAvailability.backend === "linux-bwrap",
    otherGatewayAlive,
    logger,
    events: "sandbox.launch_files",
  });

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

  // Said here, once per start, and not where `claude` is spawned: this process's `PATH` does not change while it runs.
  const skippedPathEntries = untrustedPathEntries(processSearchPath());
  if (env.providers[MCP_BRIDGE_PROVIDER_ID] !== undefined && skippedPathEntries.length > 0) {
    logger.warn("claudecode.path_entries_skipped", {
      entries: skippedPathEntries,
      message: "PATH has entries that are not absolute paths; the claude CLI is started without them.",
    });
  }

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
    claudeCodeFilesDir: dataLayoutPaths.cliFilesDir,
    logger,
    toolPolicy,
    credentialMonitor,
    hookRegistry,
    usageAggregator,
    injectionScan,
    providerSettings: env.providerSettings,
    claudeCodeProjectsDir: getDefaultClaudeCodeProjectsDir(),
    claudeCodeTempDir: getDefaultClaudeCodeTempDir(),
    // Made by the foundation; every one-shot call without a folder of its own starts here (T-1884). One watch per
    // Gateway: a folder found not empty is said once.
    claudeCodeOneshotFolder: new EmptyFolderWatch(dataLayoutPaths.oneshotCliWorkDir, "claudecode.oneshot_dir_not_empty"),
    claudeCodeSessions,
    // A conversation keeps its `claude` process between turns for the prompt cache's lifetime (T-1918).
    claudeCodeWarmIdleMs: CLAUDECODE_WARM_IDLE_MS,
    // One per Gateway: a model that refused pictures gets text from then on, on every route (T-1870).
    pictureRefusals: new PictureRefusalMemory(),
    // No toolRegistry — sessionAwareExecute injects it per session
  }, secretSources ? (id) => secretSources.provider(id) : undefined);
  // Checks the registration result, not key presence: a claudecode-only config is a valid provider config.
  if (router.providerCount === 0) {
    stderr(noProvidersWarning(locale));
  }

  return { mcpServer, router, claudeCodeSessions };
}

export type McpAndRouter = Awaited<ReturnType<typeof assembleMcpAndRouter>>;
