/**
 * contracts/config/skills-config.ts
 *
 * The `skills` section of the config file. `disabled` lists the bundled skills the owner turned off, by name; a name
 * this build does not know (a skill of another version) is allowed and kept.
 */
import { Type } from "@sinclair/typebox";

export const SkillsConfigSchema = Type.Object({
  disabled: Type.Optional(Type.Array(Type.String())),
});
