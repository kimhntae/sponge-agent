import React from "react";
import { Box, Text } from "ink";
import type { ChatConnectNotice } from "../../../../contracts/channels/chat-connect-notices.js";
import { COLOR } from "../theme.js";

/**
 * The lines `sponge chat` printed before this screen came up (the connection line and its warnings, T-1846), drawn
 * under the banner as one block. Each line keeps the color of its severity, the same two colors a system line uses.
 */
export function ConnectNotices({ notices }: { notices: readonly ChatConnectNotice[] }): React.ReactElement {
  return (
    <Box flexDirection="column" marginBottom={1}>
      {notices.map((notice, i) => (
        <Text key={i} color={notice.severity === "warning" ? COLOR.warning : COLOR.info}>{notice.text}</Text>
      ))}
    </Box>
  );
}
