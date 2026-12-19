import fs from "node:fs";
import path from "node:path";
import { PROJECT_SKILLS_DIR, instructionLayerEntries } from "../../src/core/projects/instruction-layer.js";

/**
 * 프로젝트 폴더에 지시층 **파일**(`PROJECT.md`·`STRUCTURE.md` …)을 만든다 — 실제 프로젝트는 생성 때 이 파일들이
 * 있다(`platform/projects/store.ts`). Linux 커널(bubblewrap)은 없는 지시층 파일을 지킬 수 없어 그 세션의 셸을
 * 거부하므로(T-026 D4), 실커널 픽스처는 실제와 같은 모양이어야 한다. 이미 있는 파일은 건드리지 않는다.
 */
export function seedInstructionFiles(projectDir: string): void {
  fs.mkdirSync(projectDir, { recursive: true });
  for (const name of instructionLayerEntries()) {
    if (name === PROJECT_SKILLS_DIR) continue;
    const file = path.join(projectDir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, `# ${name}\n`);
  }
}
