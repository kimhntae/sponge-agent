/**
 * CLI side of a security alert: the gateway pushes a `securityAlert` event and the client hands its text here.
 * Kept apart from the composition code so a test can reach it. Alerts use the warning severity; the info color
 * would bury them among guidance text (same reason as `onNotice`).
 */
import type { CliRenderer } from "../../adapters/channels/cli/renderer.js";

export function createSecurityAlertHandler(
  renderer: Pick<CliRenderer, "showSystemMessage">,
): (sessionKey: string, text: string) => void {
  return (_sessionKey, text) => {
    renderer.showSystemMessage?.(text, "warning");
  };
}
