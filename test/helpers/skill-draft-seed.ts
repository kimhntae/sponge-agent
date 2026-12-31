/**
 * 초안이 이미 있는 상태를 준비한다. 초안을 쓰는 동작 자체(`SkillDraftStore.writeDraft`)를 보는 테스트는 이것을 쓰지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { skillFileIn } from "../../src/core/skills/skill-paths.js";

export function seedDraft(skillsRoot: string, name: string, content: string): void {
  const file = skillFileIn(skillsRoot, "pending", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
