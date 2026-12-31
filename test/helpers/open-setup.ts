/**
 * 위자드 테스트의 시작점 — 운영(`runSetupWizard`)과 같이 `openSetup` 으로 읽고 저장하되, 키체인은 `FakeSecurity` 다.
 * 저장소 파일은 설정 파일이 있는 임시 폴더 아래에 생긴다.
 */
import path from "node:path";
import { telegramSetupDescriptor } from "../../src/adapters/channels/telegram/setup-descriptor.js";
import { readSavedSetup } from "../../src/contracts/config/saved-setup.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { prefillFromConfig } from "../../src/core/setup/wizard-prefill.js";
import { openSetup, type SaveSetup } from "../../src/platform/config/save-setup.js";
import { openStoredSecrets } from "../../src/platform/secrets/open-stored-secrets.js";
import { FakeSecurity } from "./fake-security.js";

export async function openTestSetup(
  configPath: string,
  options: { readonly security?: FakeSecurity; readonly platform?: NodeJS.Platform } = {},
) {
  const security = options.security ?? new FakeSecurity();
  const layout = dataLayout(path.dirname(configPath));
  const stored = openStoredSecrets({ layout, runSecurity: security.run });
  const start = await openSetup({ configPath, stored, platform: options.platform ?? "darwin" });
  const saved = readSavedSetup(start.config);
  return { security, layout, stored, start, saved, prefill: prefillFromConfig(saved, telegramSetupDescriptor, start.secrets) };
}

/** 저장까지 가지 않는 테스트용. 불리면 테스트가 길을 벗어난 것이다. */
export const saveNotExpected: SaveSetup = async () => {
  throw new Error("save not expected");
};
