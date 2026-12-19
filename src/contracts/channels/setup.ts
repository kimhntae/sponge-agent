/**
 * contracts/channels/setup.ts
 *
 * What the setup wizard needs to know about the remote channel it offers. The wizard's state machine
 * (`core/setup/wizard-machine.ts`) holds one channel slot — enabled, token, owner id — and reads and writes
 * the channel's config section only through this descriptor, so the shape of that section lives with the
 * channel (`adapters/channels/<name>/setup-descriptor.ts`).
 */
import type { WizardConfig } from "../config/wizard-config.js";
import type { RemoteChannelType } from "./descriptor.js";

/** The values the wizard edits for a channel. */
export type ChannelSetupValues = {
  readonly token: string;
  /** The owner's id on that channel: the saved one, or the one confirmed on the owner-claim step. */
  readonly ownerId?: number;
};

/**
 * What the config file holds for the channel, enabled or not. It only tells the user what is about to change: whether
 * the entered token is the saved one (messages may be waiting for it) and who the owner is now. It never fills a
 * screen, skips the claim or is saved — that is what `ChannelSetupValues` is for.
 */
export type SavedChannelOwner = {
  readonly ownerId: number;
  /** Without surrounding spaces. Absent when the file has no usable token. */
  readonly token?: string;
};

/** The part of the `channels` config section a remote channel writes. */
export type RemoteChannelsConfig = Pick<WizardConfig["channels"], RemoteChannelType>;

export interface ChannelSetupDescriptor {
  readonly channel: RemoteChannelType;
  /** Name shown on the wizard screens and in its messages. */
  readonly displayName: string;
  /**
   * Reads the channel's saved settings from the raw `channels` section of an untrusted config.
   * `undefined` when the channel is not enabled there (the wizard then starts with it off).
   */
  readPrefill(channels: Readonly<Record<string, unknown>> | undefined): ChannelSetupValues | undefined;
  /**
   * Reads the saved owner for comparing and informing only (`SavedChannelOwner`). Unlike `readPrefill` it also reads
   * a channel that is turned off. `undefined` when there is no readable owner.
   */
  readSavedOwner(channels: Readonly<Record<string, unknown>> | undefined): SavedChannelOwner | undefined;
  /** The config entries to save when the channel is enabled. */
  buildEntries(values: ChannelSetupValues): RemoteChannelsConfig;
  /**
   * The config entries to save when the channel is turned off. Setup records "off" instead of
   * dropping the section, so an env-supplied token cannot turn the channel back on.
   */
  buildDisabledEntries(): RemoteChannelsConfig;
}
