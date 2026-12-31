import type { ScanResult } from "../../../contracts/security/content-scan.js";
import type { AttemptInput } from "../../../contracts/execution.js";
import { channelTypeOrLocal } from "../../../contracts/channels/local-channel.js";
import type {
  ToolCallHooks,
  AdvertisedToolDefinition,
  ToolDefinition,
  ToolDenial,
  ToolRegistry,
} from "../../../contracts/tools/registry.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type {
  PolicyContext,
  PolicyDecision,
  PolicyDenyDetail,
  ToolPolicy,
} from "../../../contracts/security/tool-policy.js";
import type { HookEmitter } from "../../../contracts/security/monitor.js";
import type { InjectionScanConfig } from "../../../contracts/security/content-scan.js";
import {
  scanToolResult,
  wrapUntrustedContent,
  formatBlockedResult,
  toolResultScanText,
} from "../../../core/security/untrusted-content-scanner.js";
import { scanForCredentials, maskCredentials } from "../../../core/security/credential-patterns.js";
import { declarePathsFor, isPathExemptToolName } from "../../tools/path-declarations.js";
import { hookArgs } from "../../tools/hook-args.js";
import { bashCommandOf } from "../../../core/tools/bash-command.js";
import { readShellCommandReadings } from "../../../core/security/shell-command-readings.js";
import type { PathAccess } from "../../../contracts/security/path-access.js";
import { boundaryDenyHint, boundaryHintAfterApproval } from "../../../core/security/boundary-guidance.js";
import { APPROVAL_DENY_REASON } from "../../../contracts/security/approval.js";
import { errorMessage, hasErrorCode } from "../../../contracts/errors.js";
import { NEEDS_NEWER_MACOS, linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import {
  bareToolName,
  renderToolDefinition,
  renderToolNames,
  renderToolNamesDeep,
  type ToolNaming,
} from "../../../core/tools/tool-name-placeholder.js";
import { truncateToolResult, type RecordedResultRef } from "./tool-result-truncator.js";
import { hasSizeArgument } from "../../../core/tools/size-argument.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../core/text/template.js";
import { invalidInputText } from "../../tools/define-tool.js";
import { PictureToolResult, type ModelPicture, type PictureOrigin, type ToolPicture } from "../../../contracts/tools/tool-picture.js";

/**
 * What one tool call came to — the one place a result becomes what the model reads.
 *
 * - `value`: the result as it ran (names filled, credentials masked, scanned) — what the transcript records.
 * - `text`: `value` as text, cut to the shared size limit — what the model is shown. Built here once so the
 *   API loop and the MCP server (claudecode) send the same thing.
 * - `isError`: decided by which branch the call ended on (the tool threw, or there was no registry), not by
 *   the shape of the text — a tool that returns a string starting like an error is still a normal result.
 * - `pictures`: what the tool showed as pictures (`PictureToolResult`, T-1481), each with its notice — for the model
 *   in this run only. They never enter `value`, so the transcript, the hook and the scans see the text alone, and
 *   they are not cut. Empty for every other result and every refusal or error.
 * - `picturesAsText`: present exactly when `pictures` is not empty — the pictures as text, for a model that cannot take
 *   pictures (T-1870). The run loop calls it only then; what the tool reads goes through the same name filling,
 *   masking, injection scan and cut as `text`, and like the pictures it reaches the model only, never the transcript.
 *   What the scan found in it goes to the `on_tool_result` hooks as a second event of the call (T-2048).
 */
export type ToolOutcome = {
  value: unknown;
  text: string;
  isError: boolean;
  pictures: readonly ModelPicture[];
  picturesAsText?: () => Promise<string>;
};

/** `JSON.stringify(undefined)` is undefined at runtime despite its type; a tool that returns nothing still yields text. */
function resultText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

/**
 * Builds the outcome from a final value: the text is made and cut here only. `recorded` is the reference of the tool
 * line the result was recorded as — with it a long result is cut short for the model, which can read the rest with
 * `tool_output` (T-1933, `truncateToolResult`). `sizedByArgument`: the tool has a size argument, so that shorter cut
 * does not apply (T-1957).
 */
export function toolOutcome(
  value: unknown,
  isError: boolean,
  toolName: string,
  logger?: StructuredLogger,
  pictures: readonly ModelPicture[] = [],
  recorded?: RecordedResultRef,
  sizedByArgument = false,
): ToolOutcome {
  return {
    value,
    text: truncateToolResult(resultText(value), toolName, logger, recorded, sizedByArgument),
    isError,
    pictures,
  };
}

/**
 * Reports how a call ended through `onToolResult`, with the call's name and input (the claudecode path matches the
 * CLI stream's call by them), and returns the reference of the tool line the runtime recorded, if it recorded one.
 */
function reportResult(
  attemptInput: AttemptInput,
  toolCall: { id: string; name: string; input: unknown },
  result: unknown,
  isError: boolean,
  naming: ToolNaming,
): RecordedResultRef | undefined {
  const ref = attemptInput.onToolResult?.(toolCall.id, result, isError, { name: toolCall.name, input: toolCall.input });
  return typeof ref === "string" ? { ref, naming } : undefined;
}

/**
 * Each picture with the notice that goes before it on every provider (T-1481). A page's text is wrapped only when the
 * injection scan finds a signature; a picture cannot be scanned, so its notice is always there and says so. The notice
 * goes before a page's screen, a picture file and a PDF page alike, so it names the tool and claims no place: told
 * that a local file was a web page's picture, cc-sonnet passed that on 7 times out of 7 (T-2421). A picture the user
 * sent themselves gets its own words (T-2231): saying someone else may have made it would cast doubt on the user.
 */
function picturesForModel(
  pictures: readonly ToolPicture[],
  shownBy: PictureOrigin,
  toolName: string,
  naming: ToolNaming,
): ModelPicture[] {
  if (pictures.length === 0) return [];
  const copy = MODEL_COPY.results.toolPicture;
  const notice = renderToolNames(fillTemplate(shownBy === "user" ? copy.userNotice : copy.notice, { tool: `{{tool:${toolName}}}` }), naming);
  return pictures.map((picture) => ({ mimeType: picture.mimeType, data: picture.data, notice }));
}

/**
 * The pictures as text, made only when called (T-1870): the tool's own reading of what the pictures show, under a line
 * that says why text came instead. The reading is page text like any tool result, so it gets the same treatment as
 * `text` — names filled, credentials masked, the injection scan, the size cut. With no reading, or one that failed, the
 * model is still told a picture was there and could not be shown, so it does not act as if the tool showed nothing.
 *
 * `onDetected` gets the scan's verdict when it found a signature, before the text is handed back (T-2048).
 */
function picturesAsTextFor(
  textInstead: (() => Promise<string>) | undefined,
  toolName: string,
  naming: ToolNaming,
  deps: Pick<ExecutorDeps, "injectionScan" | "logger">,
  onDetected: (injection: ScanResult) => Promise<void>,
): () => Promise<string> {
  const tool = `{{tool:${toolName}}}`;
  const noText = (): string => renderToolNames(fillTemplate(MODEL_COPY.results.toolPicture.noText, { tool }), naming);
  return async () => {
    if (textInstead === undefined) return noText();
    let reading: string;
    try {
      reading = await textInstead();
    } catch (error) {
      deps.logger?.warn("tool.picture.text_failed", { tool: toolName, message: errorMessage(error) });
      return noText();
    }
    const { result: sanitized, injection } = sanitizeToolResult(renderToolNamesDeep(reading, naming), toolName, deps);
    if (injection?.detected) await onDetected(injection);
    const header = renderToolNames(fillTemplate(MODEL_COPY.results.toolPicture.textInstead, { tool }), naming);
    return `${header}\n${truncateToolResult(resultText(sanitized), toolName, deps.logger)}`;
  };
}

export type ExecutorDeps = {
  model: string;
  /**
   * Required: without a policy every tool call would run unjudged, and nothing would say so. The
   * production assembly always has one (`app/bootstrap/provider-router.ts`); making the type say the
   * same lets the compiler list every assembly that forgot it.
   */
  toolPolicy: ToolPolicy;
  hookRegistry?: HookEmitter;
  logger?: StructuredLogger;
  toolRegistry?: ToolRegistry;
  /** Scanning stays enabled when omitted (fail-secure). */
  injectionScan?: InjectionScanConfig;
  /**
   * How this provider's model calls a tool — fills the `{{tool:x}}` placeholders in results and refusal
   * sentences (`core/tools/tool-name-placeholder.ts`). Absent means the bare internal name (the API
   * providers); the MCP server passes `spongeMcpToolName`.
   */
  toolName?: ToolNaming;
};

/**
 * Scans tool results for injection against the full original, before truncation (transcript-history).
 * high: replaces the text without injecting the original; low: wraps it as untrusted.
 * Signature text is never written to the log.
 *
 * `unmarked` is the result without the tool's own line marks (`ToolCallHooks.onUnmarkedResult`): scanned along with
 * `result`, never returned or logged.
 *
 * `injection` is the scan's verdict, handed to the `on_tool_result` hooks; absent when the scan is off.
 */
function sanitizeToolResult(
  result: unknown,
  toolName: string,
  deps: Pick<ExecutorDeps, "injectionScan" | "logger">,
  unmarked?: unknown,
): { result: unknown; injection?: ScanResult } {
  const scanText = toolResultScanText(result);

  // Credential masking runs **before the injection scan**. The injection low path wraps the result,
  // so in the reverse order a token would reach the transcript **inside** the wrapped string.
  // It runs even when `injectionScan.enabled === false`: credentials are a separate control, not a
  // sub-feature of the injection scan. Disabling injection scanning must not leak tokens.
  //
  // A cheap check of the whole text decides; only a hit pays for the replacement.
  let sanitized: unknown = result;
  let text = scanText;
  if (scanForCredentials(scanText) !== undefined) {
    const mask = maskCredentials(scanText);
    text = mask.masked;
    // Even when the input was an object, returns the masked **string**. Re-parsing would turn
    // the values into `[REDACTED:...]` and shift the types. A string suffices for the model; a rare path.
    sanitized = mask.masked;
    // Does not keep the value. If logs became a new leak path, the fix would be meaningless.
    deps.logger?.warn("security.credential.masked", {
      tool: toolName,
      patterns: mask.patterns,
      count: mask.count,
    });
  }

  if (deps.injectionScan?.enabled === false) return { result: sanitized };
  // The strings are read from `result`, the JSON view from the masked `text`: only signature IDs come out.
  const scan = scanToolResult(result, { serialized: text, unmarked });
  if (!scan.detected) return { result: sanitized, injection: scan };

  const signatureIds = scan.findings.map((f) => f.signatureId);
  if (scan.severity === "high") {
    deps.logger?.warn("security.injection.blocked", {
      tool: toolName,
      signatureIds,
      severity: scan.severity,
    });
    return { result: formatBlockedResult(scan.findings, `tool result (${toolName})`), injection: scan };
  }
  deps.logger?.info("security.injection.wrapped", { tool: toolName, signatureIds });
  return { result: wrapUntrustedContent(text, scan.findings), injection: scan };
}

/**
 * Policies that do not implement `decide()` fall back to `check()`.
 *
 * The fallback path yields the same verdict (allow/deny); only the reason becomes a generic phrase.
 */
function resolvePolicyDecision(policy: ToolPolicy, context: PolicyContext): PolicyDecision {
  if (policy.decide) return policy.decide(context);
  return policy.check(context) === "deny"
    ? { verdict: "deny", layer: "unknown", reason: "Not allowed by the tool policy." }
    : { verdict: "allow" };
}

/**
 * Prefix of a policy denial result — what the model sees. The `cron_create` pre-check does not read it;
 * it gets the refusal's layer and rule through `AttemptInput.onToolDenied`.
 */
export const TOOL_POLICY_DENIAL_PREFIX = "[DENIED by tool policy:";

/**
 * A denied tool call is still **a call that happened**: it fires the start and result callbacks as usual.
 *
 * ## Why it is needed (2026-09-13)
 *
 * Previously both denial paths returned early, before the callbacks. As a result:
 * - `runtime` emits `tool.start` from `onToolCall`, so **denied calls never showed up in the CLI**.
 *   Unless the model mentioned them in prose, the user could not tell that the policy had blocked them.
 * - The `cron_create` pre-check observed denials through these callbacks, but since they never
 *   fired, it **caught no denials at all** (it always reported "nothing blocked"). It now reads
 *   `onToolDenied`, which fires here between the two.
 *
 * Both symptoms share one root cause, so they are fixed in one place.
 *
 * **The hook (`on_tool_call`) does not fire.** A hook is a pre-execution extension point and assumes
 * that execution follows; attaching it to a denied call breaks that assumption. Only the observation
 * path (display and checks) is opened here.
 */
function emitDeniedCall(
  attemptInput: AttemptInput,
  toolCall: { id: string; name: string; input: unknown },
  sentence: string,
  detail: ToolDenial,
  naming: ToolNaming,
): { denial: string; recorded: RecordedResultRef | undefined } {
  // Filled before it is recorded, so the transcript and the screen hold what the model read.
  const denial = renderToolNames(sentence, naming);
  attemptInput.onToolCall?.(toolCall.id, toolCall.name, toolCall.input);
  attemptInput.onToolDenied?.(toolCall, detail);
  // `isError: false` — a denial is **not an execution error** (decided in TC-2.12). It is a
  // result the model reads and reacts to; the user sees a completed tool block with the denial reason.
  // This value only colors the CLI tool block; it does not affect run lifecycle or failover.
  const recorded = reportResult(attemptInput, toolCall, denial, false, naming);
  return { denial, recorded };
}

/**
 * Builds the denial reason into a tool result string that the model reads.
 *
 * The `[DENIED by tool policy` prefix is kept for compatibility with existing code that inspects this
 * string. A denial is not an execution error: its outcome carries `isError: false`.
 *
 * ⚠️ This path goes through the LLM. The reason is only passed to the model, and the model writes the
 * sentence the user sees, so user-facing wording is not guaranteed here.
 */
function formatPolicyDenial(detail: PolicyDenyDetail, boundaryHint = ""): string {
  // Path-boundary denials get the home path and alternatives. With only the reason, the model
  // looks for a workaround instead.
  const hint = detail.layer === "path-boundary" ? boundaryHint : "";
  return `${TOOL_POLICY_DENIAL_PREFIX} ${detail.reason}${hint}]`;
}

/**
 * Hooks for one registry call: a refusal decided inside the registry (the bash gate) reaches `onToolDenied` for this call, like a policy refusal does through `emitDeniedCall`.
 * `judgedPaths` is the very list the policy judged, so the tool acts on the file that was approved.
 */
function registryHooks(
  attemptInput: AttemptInput,
  toolCall: { id: string; name: string; input: unknown },
  onDenied: () => void,
  onUnmarkedResult: ((result: unknown) => void) | undefined,
  judgedPaths: readonly PathAccess[] | undefined,
): ToolCallHooks | undefined {
  // Nothing to hand over, no hooks: the registry is called exactly as before.
  const onToolDenied = attemptInput.onToolDenied;
  if (!onToolDenied && !onUnmarkedResult && !judgedPaths) return undefined;
  return {
    ...(judgedPaths ? { judgedPaths } : {}),
    ...(onToolDenied ? { onDenied: (denial: ToolDenial) => { onDenied(); onToolDenied(toolCall, denial); } } : {}),
    ...(onUnmarkedResult ? { onUnmarkedResult } : {}),
  };
}

/** Owner sessions only: output that third parties can see must not carry the home path. */
function boundaryHintFor(attemptInput: AttemptInput, rule?: PolicyDenyDetail["rule"]): string {
  return attemptInput.sessionTrust?.reach === "owner-only" && attemptInput.workingDir
    ? boundaryDenyHint(attemptInput.workingDir, rule)
    : "";
}

/**
 * Paths this tool call declares it touches. **Computed once per run.**
 *
 * The policy verdict and the hook must see **the same value**. If each computed it separately, two
 * bases would produce two results, and once they diverged the hook would judge a different file
 * (the `write-guard-recorder` before 2026-09-20 did this). So the computation lives here only, and
 * the result flows downward.
 *
 * With no `workingDir`, **no paths are extracted**: resolving relative paths without a base would name
 * the wrong files, and a verdict on those would be wrong. Exempt tools are not subject to path verdicts
 * and pass through; the rest fall to `[]` (denial), which is fail-closed.
 */
export function declareForAttempt(
  toolCall: { name: string; input: unknown },
  attemptInput: AttemptInput,
  onUnregisteredTool?: (toolName: string) => void,
): readonly PathAccess[] | undefined {
  const workingDir = attemptInput.workingDir;
  if (workingDir === undefined) {
    return isPathExemptToolName(toolCall.name) ? undefined : [];
  }
  return declarePathsFor(toolCall.name, toolCall.input, {
    workingDir,
    // Used only to compute target paths for skill write tools. If unset, those tools' declarations
    // become `[]`, and PathBoundaryPolicy denies them (fail-closed).
    ...(attemptInput.projectSkillsDir ? { projectSkillsDir: attemptInput.projectSkillsDir } : {}),
    ...(onUnregisteredTool ? { onUnregisteredTool } : {}),
  });
}

export function buildPolicyContext(
  toolCall: { name: string; input: unknown },
  attemptInput: AttemptInput,
  paths: readonly PathAccess[] | undefined,
): PolicyContext {
  const command = bashCommandOf(toolCall.name, toolCall.input);
  return {
    toolName: toolCall.name,
    channelId: attemptInput.sessionKey,
    channelType: channelTypeOrLocal(attemptInput.channelType),
    isOwner: attemptInput.isOwner ?? false,
    command,
    // The command is read **once, here**, like the paths: every policy takes this reading instead of cutting
    // the command again with a lexer reading of its own choice (T-1585).
    ...(command !== undefined ? { shell: readShellCommandReadings(command) } : {}),
    // An unset value is treated as "shared" by the policy (fail-closed).
    ...(attemptInput.sessionTrust ? { sessionTrust: attemptInput.sessionTrust } : {}),
    ...(paths ? { paths } : {}),
    // The boundary is per session, but the policy engine is created once per process, so it flows in
    // as a verdict input rather than through the constructor (same way as sessionTrust).
    ...(attemptInput.sandbox ? { sandbox: attemptInput.sandbox } : {}),
    ...(attemptInput.pathGrants ? { pathGrants: attemptInput.pathGrants } : {}),
  };
}

/**
 * The tool definitions as this provider's model reads them — the one way every provider (the API
 * executors and the MCP server) lists tools, so no path advertises a `{{tool:x}}` placeholder unfilled.
 */
export async function listToolsForModel(
  registry: ToolRegistry | undefined,
  naming: ToolNaming = bareToolName,
): Promise<AdvertisedToolDefinition[]> {
  const tools = (await registry?.listTools()) ?? [];
  return tools.map((tool) => renderToolDefinition(tool, naming));
}

/**
 * Why a call cannot run as written, decided before anything reads its input: the name is not in the
 * registry, or the input does not match the tool's schema (`ToolDefinition.parseInput`). `{ definition }` means
 * the call goes on to path declaration and policy, with the definition found here — the funnel reads its schema
 * once more at the end (`hasSizeArgument`, T-1957) instead of listing the tools again.
 *
 * ## Why this runs first (T-1219)
 *
 * Path declaration reads the input to name the paths a call touches. An input it cannot read, and a name it
 * does not know, both declare no paths, and the path-boundary policy refuses that as "outside the allowed
 * work boundary" — a wrong reason, which sends the model to a workaround (bash) or the same call again. The
 * tool's own "invalid input" error was never reached, because the refusal came before execution. Checking
 * here, once, in the funnel every provider uses, gives the model the real reason.
 *
 * The empty-declaration refusal itself stays: it still guards a valid call whose paths cannot be named.
 * Every definition carries `parseInput` (T-1284), so every listed call is checked here. The registry still
 * receives the call's own input: the tool's door (`implementTool`) runs this same parser and hands the body
 * the checked value, so no body parses again and a refusal reads the same wherever it is met (T-1548).
 */
type InputRejection = {
  readonly text: string;
  readonly event: "tool.unknown" | "tool.input.invalid" | "tool.list.failed";
};

async function checkInput(
  toolCall: { name: string; input: unknown },
  registry: ToolRegistry,
  naming: ToolNaming,
): Promise<InputRejection | { readonly definition: ToolDefinition }> {
  let tools: ToolDefinition[];
  try {
    tools = await registry.listTools();
  } catch (error) {
    // A registry that cannot list its tools (an assembly error such as two registries offering one name)
    // could not run the call either; it ends as a failed call here instead of escaping the funnel.
    return { text: errorMessage(error), event: "tool.list.failed" };
  }
  const definition = tools.find((tool) => tool.name === toolCall.name);
  if (!definition) {
    // Still refused (fail-closed); the names are placeholders so each provider's model reads its own form.
    const text = fillTemplate(MODEL_COPY.results.toolCall.unknownTool, {
      name: toolCall.name,
      tools: tools.length > 0 ? tools.map((tool) => `{{tool:${tool.name}}}`).join(", ") : "(none)",
    });
    return { text: renderToolNames(text, naming), event: "tool.unknown" };
  }
  const parsed = definition.parseInput(toolCall.input);
  if (!parsed.ok) {
    return { text: invalidInputText(toolCall.name, parsed.issues), event: "tool.input.invalid" };
  }
  return { definition };
}

/**
 * Why this machine cannot open the paths a call declared, or `undefined` when it can (T-2441). A judged path is opened
 * only without following a link (`platform/fs/link-free-path.ts`), and a macOS before 15.2 has no way to do that.
 *
 * Asked here, once for every tool that declares a path, and before the approval window: an approval cannot make such a
 * call succeed (spec PM-07). A tool that got past this would still open nothing; it only could not say why.
 */
async function cannotOpenPaths(): Promise<string | undefined> {
  try {
    await linkFreeAccess();
    return undefined;
  } catch (error) {
    return hasErrorCode(error, NEEDS_NEWER_MACOS) ? MODEL_COPY.results.fsErrors.needsNewerMacos : errorMessage(error);
  }
}

export async function executeToolCall(
  toolCall: { id: string; name: string; input: unknown },
  attemptInput: AttemptInput,
  signal: AbortSignal,
  deps: ExecutorDeps,
): Promise<ToolOutcome> {
  const { toolPolicy, hookRegistry, logger, model } = deps;
  const naming = deps.toolName ?? bareToolName;
  const registry = attemptInput.toolRegistry ?? deps.toolRegistry;

  // Before paths, policy and hooks: a call that cannot run as written ends here as a failed tool call, the
  // same shape as a tool that threw. It is not a policy refusal, so `onToolDenied` does not fire — the cron
  // pre-check would otherwise read it as "blocked by policy". With no registry there is nothing to check
  // against; the order below is unchanged and ends at "no tool registry".
  const checked = registry ? await checkInput(toolCall, registry, naming) : undefined;
  const failBeforeRun = (text: string, event: string): ToolOutcome => {
    logger?.warn(event, { tool: toolCall.name });
    const result = `[Tool execution error: ${text}]`;
    attemptInput.onToolCall?.(toolCall.id, toolCall.name, toolCall.input);
    const recorded = reportResult(attemptInput, toolCall, result, true, naming);
    return toolOutcome(result, true, toolCall.name, logger, [], recorded);
  };
  if (checked !== undefined && !("definition" in checked)) return failBeforeRun(checked.text, checked.event);

  // Paths are declared **once, here**. The policy and the hook both take this value; if each computed
  // it, they could diverge, and then the two would judge different files.
  const declaredPaths = declareForAttempt(toolCall, attemptInput, (name) =>
    logger?.warn("tool.paths.unregistered", { tool: name }),
  );

  // The order is **policy → approval window** (spec PM-07: the approval window appears only for calls
  // that can succeed with that approval). Asking first and denying afterward would make the approval a lie.
  // A policy `ask` (approval for a path outside) is **held** and asked last, after the verdict chain passes.
  // (bash is exempt from path verdicts here; its approval runs in its own gate, `BashPermissionGate`.)
  const context = buildPolicyContext(toolCall, attemptInput, declaredPaths);
  const decision = resolvePolicyDecision(toolPolicy, context);
  if (decision.verdict === "deny") {
    // Also logged here, so observation is not empty when a non-engine ToolPolicy is injected.
    // (A separate event from the engine's internal `tool_policy.denied`, at a different layer.)
    logger?.info("tool.policy.denied", { tool: toolCall.name, layer: decision.layer });
    const { denial, recorded } = emitDeniedCall(
      attemptInput,
      toolCall,
      formatPolicyDenial(decision, boundaryHintFor(attemptInput, decision.rule)),
      decision.rule === undefined ? { layer: decision.layer } : { layer: decision.layer, rule: decision.rule },
      naming,
    );
    return toolOutcome(denial, false, toolCall.name, logger, [], recorded);
  }
  // After the policy, so a sealed path keeps its own reason. A fact about the machine, not a refusal by policy: it ends
  // like a call that cannot run as written, and `onToolDenied` does not fire.
  const unopenable = declaredPaths?.length ? await cannotOpenPaths() : undefined;
  if (unopenable !== undefined) return failBeforeRun(renderToolNames(unopenable, naming), "tool.link_free.unavailable");

  const pendingAsk: Extract<PolicyDecision, { verdict: "ask" }> | undefined =
    decision.verdict === "ask" ? decision : undefined;

  if (pendingAsk) {
    // The verdict chain and gates have all passed; only the outside-path approval remains (Phase B D-B3).
    // No approval function means no surface to ask on; nothing allows without asking (spec PM-11).
    const outcome = attemptInput.requestPathApproval
      ? await attemptInput.requestPathApproval({
          kind: "path",
          toolName: toolCall.name,
          accesses: pendingAsk.paths.map((p) => ({ path: p.path, mode: p.mode })),
        })
      : ({ granted: false, reason: "unavailable" } as const);
    if (!outcome.granted) {
      logger?.info("tool.policy.denied", { tool: toolCall.name, layer: "path-boundary" });
      const { denial, recorded } = emitDeniedCall(
        attemptInput,
        toolCall,
        formatPolicyDenial(
          { layer: "path-boundary", reason: APPROVAL_DENY_REASON[outcome.reason] },
          // After the user's own answer the result sentence stands alone (T-1953).
          boundaryHintAfterApproval(outcome.reason) ? boundaryHintFor(attemptInput) : "",
        ),
        // Every asked path is an outside path; the rule says so for the cron precheck.
        { layer: "path-boundary", rule: "outside" },
        naming,
      );
      return toolOutcome(denial, false, toolCall.name, logger, [], recorded);
    }
    // Approved: this call proceeds. Session or permanent grants are recorded; later calls are free-tier.
  }

  if (hookRegistry) {
    await hookRegistry.emit("on_tool_call", {
      runId: attemptInput.runId,
      sessionKey: attemptInput.sessionKey,
      sessionId: attemptInput.sessionId,
      toolName: toolCall.name,
      toolInput: toolCall.input,
      attempt: attemptInput.attempt,
      model,
      ...(declaredPaths ? { paths: declaredPaths } : {}),
    });
  }
  attemptInput.onToolCall?.(toolCall.id, toolCall.name, toolCall.input);

  if (!registry) {
    // Every way a started tool ends goes through `onToolResult`: the runtime records the tool line there.
    const missing = `[No tool registry — cannot execute ${toolCall.name}]`;
    const recorded = reportResult(attemptInput, toolCall, missing, true, naming);
    return toolOutcome(missing, true, toolCall.name, logger, [], recorded);
  }

  let result: unknown;
  let isError = false;
  let pictures: readonly ToolPicture[] = [];
  let shownBy: PictureOrigin = "outside";
  let textInstead: (() => Promise<string>) | undefined;
  // Set by a tool that attaches line marks (`attachesLineMarks`); `undefined` until it reports.
  let unmarked: { readonly result: unknown } | undefined;
  let denied = false;
  const marksLines = checked?.definition.attachesLineMarks === true;
  try {
    result = await registry.executeTool(
      toolCall.name,
      toolCall.input,
      signal,
      ...hookArgs(
        registryHooks(
          attemptInput,
          toolCall,
          () => { denied = true; },
          marksLines ? (reported) => { unmarked = { result: reported }; } : undefined,
          // An empty list names nothing to act on; the path policy has refused such a call before this.
          declaredPaths?.length ? declaredPaths : undefined,
        ),
      ),
    );
    // Pictures leave here: everything below — names, masking, scans, hook, transcript — sees the text only.
    if (result instanceof PictureToolResult) {
      pictures = result.pictures;
      shownBy = result.shownBy;
      textInstead = result.textInstead;
      result = result.text;
    }
    logger?.info("tool.executed", { tool: toolCall.name });
  } catch (error) {
    const message = errorMessage(error);
    logger?.error("tool.execution.error", { tool: toolCall.name, message });
    result = `[Tool execution error: ${message}]`;
    isError = true;
  }

  // Filled before scanning and recording, so the scan, the hook, the transcript and the model see one text.
  result = renderToolNamesDeep(result, naming);
  // A success that did not report means the hook was lost on the way: a phrase cut by the marks would pass unseen.
  if (marksLines && unmarked === undefined && !isError && !denied && deps.injectionScan?.enabled !== false) {
    logger?.warn("security.injection.unmarked_missing", { tool: toolCall.name });
  }
  const screened = sanitizeToolResult(result, toolCall.name, deps, isError ? undefined : unmarked?.result);
  result = screened.result;

  const emitToolResult = async (injection: ScanResult | undefined, paths: readonly PathAccess[] | undefined): Promise<void> => {
    await hookRegistry?.emit("on_tool_result", {
      runId: attemptInput.runId,
      sessionKey: attemptInput.sessionKey,
      sessionId: attemptInput.sessionId,
      toolName: toolCall.name,
      toolInput: toolCall.input,
      toolResult: result,
      ...(injection ? { injection } : {}),
      attempt: attemptInput.attempt,
      model,
      ...(paths ? { paths } : {}),
    });
  };
  await emitToolResult(screened.injection, declaredPaths);
  const recorded = reportResult(attemptInput, toolCall, result, isError, naming);

  const outcome = toolOutcome(
    result,
    isError,
    toolCall.name,
    logger,
    picturesForModel(pictures, shownBy, toolCall.name, naming),
    recorded,
    // A registry was there, so the input check above found the definition.
    checked !== undefined && hasSizeArgument(checked.definition.inputSchema),
  );
  if (outcome.pictures.length === 0) return outcome;
  // The verdict only: the text stays with the model, and `toolResult` is the recorded one. No paths — the write watch
  // used up its pre-write copy on the first event and would take a declared file for a new one.
  const reportReading = (injection: ScanResult): Promise<void> => emitToolResult(injection, undefined);
  return { ...outcome, picturesAsText: picturesAsTextFor(textInstead, toolCall.name, naming, deps, reportReading) };
}
