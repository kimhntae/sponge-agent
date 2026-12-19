/**
 * `sponge project new <name> [description…]` — creates a project at once; everything after the name is the
 * user's description of it. No questions are asked: the project's settings are drafted with the user in
 * `sponge chat`, where an empty identity makes the agent ask what the project is for. This command has no
 * conversation to show a draft in, so it starts no first run.
 *
 * A project is only ever created by the Gateway over RPC (T-1524): the owner command service is the one place
 * that knows the creation rules (name check and suggestion, permission, default tone, binding, the work that
 * follows a creation, the log), and the Gateway is the only writer of the registry, so no second process
 * writes it without a lock. When the Gateway is off it is brought up first with the same startup guarantee
 * and the same notices as `sponge chat` and `gateway start` (`ensureCompatibleGateway` inside
 * `startGatewayWithNotices`): a starting Gateway is waited for, an idle one of another build is replaced, and
 * a foreign one, a taken port or a failed start is reported with exit 1 — never written around. A
 * session-mode Gateway started here goes down by its own idle verdict.
 * The `sponge chat` first-project flow creates through the same function.
 */
import { GatewayRpcTimeoutError } from "../../../adapters/channels/cli/gateway-rpc.js";
import { PROJECT_ID_RE } from "../../../contracts/projects/manifest.js";
import { GatewayPidFileUnreadableError } from "../../../platform/gateway/pid-file.js";
import {
  ensureCompatibleGateway,
  formatChatStartLine,
  formatIncompatibleRestart,
  formatServiceDelay,
  formatUnobservable,
  startGatewayWithNotices,
  type GatewayCommandDeps,
} from "./gateway.js";

/**
 * What `createProjectViaGateway` resolves with when the pid file may not be read (a conversation's sealed shell) —
 * the Gateway cannot be observed from here, and the notice for it is already written. Not a project id: a caller
 * that would go on to start the same Gateway again (`sponge chat` after the first-project question) stops instead,
 * so the notice is not written twice (T-1968).
 */
export const GATEWAY_UNOBSERVABLE: unique symbol = Symbol("gateway-unobservable");

export interface CreateProjectParams {
  readonly name: string;
  /** The user's description of the project; absent when none was typed. */
  readonly purpose?: string | undefined;
}

/** Creates the project and returns its id; throws on failure. */
export type ProjectSubmit = (params: CreateProjectParams) => Promise<string>;

export interface ProjectCreateDeps {
  readonly gateway: GatewayCommandDeps;
  /** Sends the `project.new` RPC to the Gateway — failures throw. */
  readonly submitViaGateway: ProjectSubmit;
  readonly stderr: (text: string) => void;
}

/**
 * Brings the Gateway up and creates the project over RPC. Every failure is written to stderr — a startup
 * failure as the multi-line `formatEnsureFailure` notice (by `startGatewayWithNotices`), a pid file that may not
 * be read as the `formatUnobservable` notice, an RPC failure here
 * as one `[sponge]` line — and comes back as `undefined` (`GATEWAY_UNOBSERVABLE` for the pid file); success is the created id. A Gateway started here is
 * announced with one line.
 */
export async function createProjectViaGateway(
  deps: ProjectCreateDeps,
  params: CreateProjectParams,
): Promise<string | undefined | typeof GATEWAY_UNOBSERVABLE> {
  const text = deps.gateway.text;
  let reachable: Awaited<ReturnType<typeof startGatewayWithNotices>>;
  try {
    reachable = await startGatewayWithNotices(deps.gateway, { stderr: deps.stderr }, () =>
      ensureCompatibleGateway(deps.gateway, {
        onRestart: (pid) => deps.stderr(formatIncompatibleRestart(text.gateway, pid)),
        onServiceDelay: (delayMs) => deps.stderr(formatServiceDelay(text.gateway, delayMs)),
      }),
    );
  } catch (error) {
    // A pid file this process may not read (a conversation's sealed shell): the same notice as `gateway status`
    // (T-1949), reported like any other startup failure.
    if (!(error instanceof GatewayPidFileUnreadableError)) throw error;
    deps.stderr(formatUnobservable(text.gateway, error));
    return GATEWAY_UNOBSERVABLE;
  }
  if (reachable === undefined) return undefined;
  if (reachable.status === "started") {
    deps.stderr(formatChatStartLine(text.gateway, reachable.mode === "service" ? "service-started" : "session-started", reachable.mode));
  }
  try {
    return await deps.submitViaGateway(params);
  } catch (error) {
    // A timeout is worded in the display language; any other failure shows its own message.
    const message =
      error instanceof GatewayRpcTimeoutError
        ? text.project.rpcTimeout(error.method)
        : error instanceof Error
          ? error.message
          : String(error);
    deps.stderr(`[sponge] ${message}\n`);
    return undefined;
  }
}

export interface ProjectNewDeps extends ProjectCreateDeps {
  readonly stdout: (text: string) => void;
}

/** @returns The process exit code */
export async function runProjectNew(args: readonly string[], deps: ProjectNewDeps): Promise<number> {
  const text = deps.gateway.text.project;
  const [sub, name, ...rest] = args;
  if (sub !== "new" || !name) {
    deps.stderr(text.usage);
    return 1;
  }
  const description = rest.join(" ").trim();
  if (!PROJECT_ID_RE.test(name)) {
    deps.stderr(text.badName(name));
    return 1;
  }
  const id = await createProjectViaGateway(deps, { name, ...(description ? { purpose: description } : {}) });
  if (typeof id !== "string") return 1;
  deps.stdout(text.created(id, text.viaGateway));
  return 0;
}
