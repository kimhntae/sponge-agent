import React from "react";
import { Box } from "ink";
import type { ChatConnectNotice } from "../../../../contracts/channels/chat-connect-notices.js";
import { BANNER_FRAMES, type BannerFace } from "../character-motion.js";
import type { CliText } from "../cli-text.js";
import { BannerBox } from "./BannerBox.js";
import { ConnectNotices } from "./ConnectNotices.js";
import { useCharacterFrames } from "./useCharacterFrames.js";

type Props = {
  face: BannerFace;
  model?: string;
  version: string;
  workspaceDir?: string;
  notices: readonly ChatConnectNotice[];
  text: Pick<CliText, "workspaceDir" | "banner">;
};

/**
 * The start banner while nothing has been said yet (T-2097): the same banner and connection lines `<Static>` would
 * print, kept in the live area so the character can move. The pictures change here, so only this part redraws.
 * `ReplApp` swaps it for the printed banner the moment the conversation begins.
 */
export function LiveBanner({ face, model, version, workspaceDir, notices, text }: Props): React.ReactElement {
  const grid = useCharacterFrames(BANNER_FRAMES[face], true);
  return (
    <Box flexDirection="column">
      <BannerBox model={model} version={version} workspaceDir={workspaceDir} character={grid} text={text} />
      {notices.length > 0 && <ConnectNotices notices={notices} />}
    </Box>
  );
}
