/**
 * platform/secrets/open-stored-secrets.ts
 *
 * Builds the stored secrets of one data folder. The Gateway, `sponge secret` and the finished-setup check each open them
 * here, so all three use the same files and the same keychain items. Opening reads nothing.
 */
import type { DataLayout } from "../../core/config/data-layout.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { realpathOrSelf } from "../sandbox/normalize.js";
import { FileSecretStore } from "./file-store.js";
import { KeychainSecretStore, type RunSecurity } from "./keychain-store.js";
import { SecretList } from "./secret-list.js";
import { StoredSecrets } from "./stored-secrets.js";

export function openStoredSecrets(deps: {
  readonly layout: DataLayout;
  /** `securityCommand(…)` outside tests. */
  readonly runSecurity: RunSecurity;
  readonly logger?: StructuredLogger;
}): StoredSecrets {
  return new StoredSecrets({
    list: new SecretList(deps.layout.secretListFile),
    stores: {
      keychain: new KeychainSecretStore({ dataDir: realpathOrSelf(deps.layout.root), run: deps.runSecurity }),
      file: new FileSecretStore(deps.layout.secretValuesFile),
    },
    ...(deps.logger ? { logger: deps.logger } : {}),
  });
}
