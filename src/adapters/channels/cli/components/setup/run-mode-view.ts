/**
 * Which lines the run-mode step, the restart question and the result screen show. Components only draw
 * these values; the rules for which lines appear live here, so they can be tested without an ink render.
 *
 * The wording comes in as an argument (`setup-text.ts`), so the same rules produce the same lines in
 * every display language. Commands and the `Gateway` label are identifiers and stay here.
 */
import {
  canChooseService,
  type RestartAnswer,
  type RunMode,
  type SetupEnvironment,
  type SetupGatewayFailureKind,
  type SetupGatewayOutcome,
} from "../../../../../core/setup/run-mode.js";
import type { SetupText } from "./setup-text.js";

export function runModeTitle(mode: RunMode, text: SetupText["runMode"]): string {
  return text.modeTitle[mode];
}

export interface RunModeOption {
  readonly mode: RunMode;
  readonly label: string;
  readonly description: string;
  /** What happens when this is chosen, if the user needs to know it. */
  readonly warning?: string;
  /** If present, this option cannot be chosen; one-line reason. */
  readonly disabledReason?: string;
}

/** Run-mode choices. The order is fixed (session, then always-on). */
export function runModeOptions(env: SetupEnvironment, text: SetupText["runMode"]): readonly RunModeOption[] {
  return [
    {
      mode: "session",
      label: text.session.label,
      description: text.session.description,
      ...(env.installed ? { warning: text.session.uninstallWarning } : {}),
    },
    {
      mode: "service",
      label: text.service.label,
      description: text.service.description,
      ...(!env.service.available && !canChooseService(env)
        ? { disabledReason: text.unavailable[env.service.reason] }
        : {}),
    },
  ];
}

export interface RestartQuestion {
  readonly lines: readonly string[];
  readonly options: readonly { readonly answer: RestartAnswer; readonly label: string }[];
}

/** The restart-or-keep question. The first choice (restart) is the default. */
export function restartQuestion(text: SetupText["restart"]): RestartQuestion {
  return {
    lines: [text.running, text.mayInterrupt],
    options: [
      { answer: "restart", label: text.restart },
      { answer: "keep", label: text.keep },
    ],
  };
}

export interface LabeledLine {
  readonly label: string;
  readonly value: string;
}

/** Run-mode line of the review screen. The restart line appears only when the question was asked. */
export function reviewRunModeLines(
  mode: RunMode,
  restart: RestartAnswer | undefined,
  text: Pick<SetupText, "runMode" | "review">,
): readonly LabeledLine[] {
  return [
    { label: text.review.runMode, value: runModeTitle(mode, text.runMode) },
    ...(restart !== undefined
      ? [{ label: "Gateway", value: restart === "restart" ? text.review.willRestart : text.review.willKeep }]
      : []),
  ];
}

const RETRY_COMMAND: Record<SetupGatewayFailureKind, string> = {
  stop: "sponge gateway restart",
  install: "sponge gateway install",
  uninstall: "sponge gateway uninstall",
  "no-response": "sponge gateway restart",
  internal: "sponge gateway status",
};

function gatewayLine(outcome: SetupGatewayOutcome, text: SetupText["result"]["gateway"]): string {
  const { gateway, failure } = outcome;
  if (failure?.kind === "stop") return text.stuck(failure.pid);
  switch (gateway.state) {
    case "verified":
      return text.verified(gateway.pid);
    case "kept":
      // If unregistering the service failed and the Gateway is still up, the "previous settings"
      // notice is wrong.
      return failure !== undefined ? text.running(gateway.pid) : text.runningOldSettings(gateway.pid);
    case "off":
      return failure !== undefined ? text.off : text.offWillStart;
    case "failed":
      return text.failed;
  }
}

export interface OutcomeView {
  readonly saved: string;
  /** One-line apply failure. Absent on success. */
  readonly failure?: string;
  readonly lines: readonly LabeledLine[];
}

/** When `home` is set, a path under it is shortened to `~`. */
function displayPath(file: string, home: string | undefined): string {
  return home !== undefined && home !== "" && file.startsWith(home) ? `~${file.slice(home.length)}` : file;
}

/** Result screen. It lists only facts read back after applying the change. */
export function outcomeView(
  outcome: SetupGatewayOutcome,
  text: Pick<SetupText, "runMode" | "result">,
  home?: string,
): OutcomeView {
  const { result } = text;
  const up = outcome.gateway.state === "verified" || outcome.gateway.state === "kept";
  const lines: LabeledLine[] = [
    { label: result.label.runMode, value: runModeTitle(outcome.mode, text.runMode) },
    { label: "Gateway", value: gatewayLine(outcome, result.gateway) },
  ];
  if (up) {
    lines.push({
      label: result.label.howToStop,
      value: outcome.mode === "service" ? result.stopService : "sponge gateway stop",
    });
  }
  if (outcome.gatewayLogPath !== "") {
    lines.push({ label: result.label.log, value: displayPath(outcome.gatewayLogPath, home) });
  }
  if (outcome.daemonLogPath !== undefined) {
    lines.push({ label: result.label.bootLog, value: displayPath(outcome.daemonLogPath, home) });
  }
  if (outcome.failure !== undefined) {
    lines.push({ label: result.label.retry, value: RETRY_COMMAND[outcome.failure.kind] });
  }
  return {
    saved: result.saved,
    ...(outcome.failure !== undefined ? { failure: result.applyFailed(outcome.failure.detail) } : {}),
    lines,
  };
}

/** Hangul characters take two columns, so labels are padded by display width. */
export function padLabel(label: string, columns: number): string {
  let width = 0;
  for (const ch of label) width += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  return label + " ".repeat(Math.max(0, columns - width));
}
