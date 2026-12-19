/**
 * adapters/channels/telegram/setup-descriptor.ts
 *
 * How the setup wizard reads and writes Telegram's config section (`channels.telegram`). The wizard keeps
 * one channel slot and goes through this descriptor, so the section's shape is known here, next to the
 * channel, and the config schema (`contracts/config/wizard-config.ts`).
 */
import { parseSavedChannelOwner } from "../../../contracts/channels/owner-claim.js";
import type { ChannelSetupDescriptor } from "../../../contracts/channels/setup.js";
import { asRecord } from "../../../contracts/parse.js";
import { parseTelegramSection, telegramTokenSwitchedOn } from "../../../contracts/config/provider-channel-config.js";

export const telegramSetupDescriptor: ChannelSetupDescriptor = {
  channel: "telegram",
  displayName: "Telegram",
  // The config is untrusted: a token counts only when the Gateway would run the bot with it
  // (`telegramTokenSwitchedOn` — an entry without `enabled` is on), and a non-finite owner id is dropped rather
  // than carried into the wizard.
  readPrefill: (channels) => {
    const section = parseTelegramSection({ channels });
    const token = section.skipped ? undefined : telegramTokenSwitchedOn(section.entry);
    if (token === undefined) return undefined;
    const ownerId = asRecord(channels?.["telegram"])?.["ownerId"];
    return { token, ...(typeof ownerId === "number" && Number.isFinite(ownerId) ? { ownerId } : {}) };
  },
  readSavedOwner: (channels) => parseSavedChannelOwner(channels?.["telegram"]),
  buildEntries: ({ token, ownerId }) => ({
    telegram: { enabled: true, botToken: token, ...(ownerId !== undefined ? { ownerId } : {}) },
  }),
  buildDisabledEntries: () => ({ telegram: { enabled: false } }),
};
