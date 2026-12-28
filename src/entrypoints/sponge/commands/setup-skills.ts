/**
 * entrypoints/sponge/commands/setup-skills.ts
 *
 * The bundled skill list for `sponge setup`, which runs without a Gateway. It is the Gateway's own list service over a
 * loader that reads the same config file, so the wizard and `/skills` judge a skill the same way. No project exists
 * here, so only a shared skill can replace a bundled one, and requirements are judged from this shell.
 */
import { fileURLToPath } from "node:url";
import { createSkillLoader } from "../../../app/bootstrap/skills.js";
import { BuiltinSkillService } from "../../../app/skills/builtin-skill-service.js";
import type { BuiltinSkillItem } from "../../../contracts/skills/builtin-admin.js";
import { createDisabledSkillsSource, saveSkillEnabled } from "../../../platform/config/skill-switches.js";
import { SinkStructuredLogger } from "../../../platform/observability/structured-logger.js";

export function createSetupSkillList(configPath: string): () => Promise<readonly BuiltinSkillItem[]> {
  const bundledSkillsDir = fileURLToPath(new URL("../../../../skills", import.meta.url));
  // A line on stderr would tear the wizard's screen; the Gateway logs the same scan problems when it starts.
  const logger = new SinkStructuredLogger({ sink: { write: () => {} } });
  const disabledSkills = createDisabledSkillsSource({ configPath });
  const service = new BuiltinSkillService({
    loader: createSkillLoader(bundledSkillsDir, () => undefined, logger, undefined, disabledSkills),
    skillsRootFor: () => undefined,
    disabledSkills,
    saveEnabled: (name, enabled) => saveSkillEnabled(configPath, name, enabled),
  });
  return () => service.list("");
}
