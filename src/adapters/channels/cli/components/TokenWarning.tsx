import React from "react";
import { Box, Text } from "ink";
import type { ContextWarning } from "../../../../core/observability/context-usage.js";
import type { CliText } from "../cli-text.js";
import { COLOR } from "../theme.js";

type Props = {
  warning: ContextWarning;
  text: Pick<CliText, "contextWarning">;
};

/**
 * Inline context-usage warning shown above the StatusBar.
 * Renders nothing below the warn threshold.
 *   - warn   (>=60% used): dim red
 *   - danger (>=80% used): red
 *
 * Warning and danger share one hue; only its brightness rises to show escalation. Because this
 * line sits directly above the status bar, a brand color would read as part of its brand segment.
 */
export const TokenWarning = React.memo(function TokenWarning({ warning, text }: Props): React.ReactElement | null {
  if (warning.level === "none") return null;
  const isDanger = warning.level === "danger";
  return (
    <Box paddingX={1}>
      <Text color={isDanger ? COLOR.danger : COLOR.warning} dimColor={!isDanger}>
        {text.contextWarning(warning.percentRemaining)}
      </Text>
    </Box>
  );
});
