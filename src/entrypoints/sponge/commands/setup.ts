/**
 * `sponge setup` — launches the install wizard and sets the exit code from the run-mode apply result.
 * The wizard (`adapters`) cannot touch the Gateway directly, so this command assembles the channel
 * and passes it in.
 */
import type { SetupGatewayOutcome, SetupGatewayPort } from "../../../core/setup/run-mode.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { StoredSecrets } from "../../../platform/secrets/stored-secrets.js";
import { spongeText, type SpongeText } from "../sponge-text.js";
import { errorMessage } from "../../../contracts/errors.js";
import { GatewayPidFileUnreadableError } from "../../../platform/gateway/pid-file.js";
import { formatUnobservable } from "./gateway.js";

export interface SetupCommandDeps {
  readonly gateway: SetupGatewayPort;
  readonly runWizard: (options: { gateway: SetupGatewayPort }) => Promise<{ outcome: SetupGatewayOutcome }>;
  readonly stderr: (text: string) => void;
  /**
   * Guidance text explaining why the wizard must not start: the config file is corrupt, or a newer build wrote it.
   * `undefined` when the config is fine.
   */
  readonly blockedByConfig: () => Promise<string | undefined>;
  /** Guidance when the list of stored secrets cannot be read; `undefined` when it can. */
  readonly blockedBySecrets: () => string | undefined;
  readonly text: SpongeText["setup"];
  /** The `gateway` copy, for the answer shared with `sponge gateway …` when the pid file may not be read. */
  readonly gatewayText: SpongeText["gateway"];
}

/**
 * Why setup must not start over an unreadable list of stored secrets, or `undefined`. Which keys are stored is not known
 * then, so going on would ask for them again and write over them.
 */
export function setupBlockedBySecrets(stored: Pick<StoredSecrets, "entries">, locale: Locale): string | undefined {
  const list = stored.entries();
  return list.kind === "ok" ? undefined : spongeText(locale).setup.secretListUnreadable(list.reason);
}

/**
 * @returns The process exit code — a corrupt or newer config, an unreadable secret list, cancellation, an error, or a failed apply returns 1.
 * Leaving a running Gateway in place is not a failure.
 */
export async function runSetupCommand(deps: SetupCommandDeps): Promise<number> {
  // Saving is refused on a corrupt or a newer build's config even after the wizard is filled in — do not start it.
  const blocked = await deps.blockedByConfig();
  if (blocked !== undefined) {
    deps.stderr(`[sponge] ${blocked}\n`);
    return 1;
  }
  const secretsBlocked = deps.blockedBySecrets();
  if (secretsBlocked !== undefined) {
    deps.stderr(secretsBlocked);
    return 1;
  }
  // The owner claim may have stopped and restarted the Gateway (T-1847): what that start reported is written however
  // the wizard ended, first, since it happened before the run mode was applied.
  const writeClaimNotices = () => {
    for (const notice of deps.gateway.takeNotices()) deps.stderr(notice);
  };
  try {
    const { outcome } = await deps.runWizard({ gateway: deps.gateway });
    writeClaimNotices();
    for (const notice of outcome.notices ?? []) deps.stderr(notice);
    return outcome.failure === undefined ? 0 : 1;
  } catch (err) {
    writeClaimNotices();
    if (err instanceof GatewayPidFileUnreadableError) {
      deps.stderr(formatUnobservable(deps.gatewayText, err));
      return 1;
    }
    const msg = errorMessage(err);
    deps.stderr(msg === "setup aborted" ? deps.text.cancelled : deps.text.failed(msg));
    return 1;
  }
}
