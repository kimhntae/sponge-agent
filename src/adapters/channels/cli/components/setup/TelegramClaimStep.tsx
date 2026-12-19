import React from "react";
import { Box, Text, useInput } from "ink";
import { claimLink, formatClaimCode } from "../../../../../core/setup/owner-claim.js";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";

/** What the claim step shows until someone sends the code. The confirmation is `TelegramOwnerConfirm`. */
export type ClaimView =
  /** Before polling: waiting for the last attempt to end, or asking Telegram about the bot. */
  | { readonly kind: "checking" }
  /** Telegram still holds updates that polling would consume. Nothing is polled until Enter. */
  | { readonly kind: "backlog"; readonly count: number }
  | { readonly kind: "waiting"; readonly username: string; readonly code: string }
  /** Polling the token failed (Telegram side). */
  | { readonly kind: "failed"; readonly message: string }
  /** The running Gateway did not stop, so nothing was polled — not a connection failure (T-1855). */
  | { readonly kind: "gatewayStuck"; readonly message: string };

/** Why this attempt started: the first one, after the user said no to a candidate, or after an error. */
export type ClaimRound = "first" | "rejected" | "retried";

type Props = {
  view: ClaimView;
  round: ClaimRound;
  /** This step stopped the running Gateway so only the claim polls the token; leaving the step restarts it. */
  gatewayPaused: boolean;
  /** Enter on the backlog notice or on an error. */
  onContinue: () => void;
  onPrev: () => void;
  text: Pick<SetupText, "claim">;
};

export function TelegramClaimStep({ view, round, gatewayPaused, onContinue, onPrev, text }: Props) {
  const asksEnter = view.kind === "backlog" || view.kind === "failed" || view.kind === "gatewayStuck";
  useInput((_, key) => {
    if (key.escape) onPrev();
    else if (key.return && asksEnter) onContinue();
  });

  const { claim } = text;
  const pausedNotice = gatewayPaused && <Text dimColor>{claim.gatewayPaused}</Text>;

  if (view.kind === "failed" || view.kind === "gatewayStuck") {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{claim.title}</Text>
        <Text color={COLOR.danger}>
          {view.kind === "gatewayStuck" ? claim.gatewayStuck(view.message) : claim.failed(view.message)}
        </Text>
        {pausedNotice}
        <Text dimColor>{claim.retryHint}</Text>
      </Box>
    );
  }

  if (view.kind === "backlog") {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{claim.title}</Text>
        <Box marginTop={1} flexDirection="column">
          <Text>{claim.backlog(view.count)}</Text>
          <Text>{gatewayPaused ? claim.backlogWarningPaused : claim.backlogWarning}</Text>
          <Text dimColor>{claim.backlogHint}</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{claim.title}</Text>
      <Text dimColor>{claim.backHint}</Text>
      {round === "rejected" && (
        <Box marginTop={1}>
          <Text>{claim.rejected}</Text>
        </Box>
      )}
      <Box marginTop={1} flexDirection="column">
        {view.kind === "waiting" ? (
          <>
            <Text>
              {claim.openLink} <Text color={COLOR.brand}>{claimLink(view.username, view.code)}</Text>
            </Text>
            <Text>
              {claim.sendCode(view.username)} <Text color={COLOR.brand}>{formatClaimCode(view.code)}</Text>
            </Text>
            <Text>{claim.keepSecret}</Text>
            <Box marginTop={1} flexDirection="column">
              <Text dimColor>{round === "first" ? claim.waiting : claim.waitingAgain}</Text>
              {pausedNotice}
            </Box>
          </>
        ) : (
          <Text dimColor>{claim.checkingBot}</Text>
        )}
      </Box>
    </Box>
  );
}
