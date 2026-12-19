import type { ChannelSetupDescriptor } from "../../src/contracts/channels/setup.js";
import { readSavedSetup } from "../../src/contracts/config/saved-setup.js";
import { prefillFromConfig, type WizardPrefill } from "../../src/core/setup/wizard-prefill.js";

/** 원시 설정 JSON → 마법사 시작 상태. 운영 경로(`setup-wizard.tsx`)와 같은 두 단계(경계 파서 → core)를 거친다. */
export function prefillFromRaw(raw: unknown, channelSetup: ChannelSetupDescriptor): WizardPrefill {
  return prefillFromConfig(readSavedSetup(raw), channelSetup);
}
