import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { BuiltinSkillItem } from "../../../../../contracts/skills/builtin-admin.js";
import { turnOffCaution } from "../../../../../core/skills/builtin-skills.js";
import { COLOR } from "../../theme.js";
import { BuiltinSkillRow, builtinNameWidth, MissingDetailRows } from "../BuiltinSkillRow.js";
import { builtinDescription, missingDetail } from "../picker-row-format.js";
import type { SetupText } from "./setup-text.js";

/** The bundled skills as the wizard holds them: not listed yet, listed, or the listing failed. */
export type SkillListing =
  | { readonly kind: "loading" | "failed" }
  | { readonly kind: "ready"; readonly skills: readonly BuiltinSkillItem[] };

/** Whether a listed skill is on: what was switched here, otherwise what the config file said. */
export function isSkillOn(skill: BuiltinSkillItem, switches: Readonly<Record<string, boolean>>): boolean {
  return switches[skill.name] ?? skill.enabled;
}

/** Whether a skill lacks a program or a variable. Such a skill cannot be switched. */
function lacksSomething(skill: BuiltinSkillItem): boolean {
  return skill.missingBins.length + skill.missingEnvs.length > 0;
}

type Props = {
  listing: SkillListing;
  switches: Readonly<Record<string, boolean>>;
  onToggle: (name: string, saved: boolean) => void;
  onNext: () => void;
  onPrev: () => void;
  text: SetupText["skills"];
  /** Cells the step has across; the wizard pads the steps, so it is narrower than the terminal. */
  columns: number;
};

export function SkillsStep({ listing, switches, onToggle, onNext, onPrev, text, columns }: Props) {
  const [cursor, setCursor] = useState(0);
  const skills = listing.kind === "ready" ? listing.skills : [];

  useInput((input, key) => {
    if (key.return) onNext();
    if (key.escape) onPrev();
    if (key.upArrow) setCursor((c) => Math.max(0, c - 1));
    if (key.downArrow) setCursor((c) => Math.max(0, Math.min(skills.length - 1, c + 1)));
    const focused = skills[cursor];
    // As in the `/skills` picker: Space leaves a skill with a missing requirement alone.
    if (input === " " && focused && !lacksSomething(focused)) onToggle(focused.name, focused.enabled);
  });

  const cautioned = skills.some((s) => !isSkillOn(s, switches) && turnOffCaution(s.name) === "web_access");

  const nameWidth = builtinNameWidth(skills.map((s) => s.name));
  const selected = skills[cursor];
  const detail = selected && lacksSomething(selected)
    ? missingDetail(selected.name, { bins: selected.missingBins, envs: selected.missingEnvs }, text)
    : " ";

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      <Text dimColor>{text.legend}</Text>
      <Box flexDirection="column" marginTop={1}>
        {listing.kind === "failed" && <Text color={COLOR.danger}>{text.loadFailed}</Text>}
        {skills.map((skill, index) => {
          const isCursor = index === cursor;
          const shadowed = skill.shadowedBy === "user" ? text.shadowedShared : text.shadowedProject;
          return (
            <Text key={skill.name} color={isCursor ? COLOR.brand : undefined} wrap="truncate-end">
              {isCursor ? "> " : "  "}
              <BuiltinSkillRow
                name={skill.name}
                nameWidth={nameWidth}
                enabled={isSkillOn(skill, switches)}
                unmet={lacksSomething(skill)}
                shadowed={skill.shadowedBy === undefined ? undefined : shadowed}
                description={builtinDescription(skill.name, text.descriptions, skill.description)}
              />
            </Text>
          );
        })}
        {skills.some(lacksSomething) && <MissingDetailRows text={detail} columns={columns} rows={2} />}
      </Box>
      {cautioned && (
        <Box marginTop={1}>
          <Text color={COLOR.danger}>{text.cautionWebAccess}</Text>
        </Box>
      )}
    </Box>
  );
}
