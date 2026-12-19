/**
 * 테스트용 스킬 승인 기록 자리(`SkillApprovalsLocator`).
 *
 * 실제 조립은 `DataLayout.skillApprovalsFileOf` 로 `state/projects/<name>/skill-approvals.json` 을 건넨다(T-1559).
 * 단위 테스트는 임시 폴더를 스킬 폴더로 쓰므로, 그 폴더 **밖**(옆)에 기록을 둔다 — 스킬 폴더 안의 옛 자리
 * (`.approved.json`)와 겹치지 않게 해서, 로더·스토어가 옛 자리를 읽지 않는다는 사실이 픽스처에 가려지지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import type { ApprovalManifest } from "../../src/contracts/skills/approval.js";

export const testApprovalsFileFor = (skillsDir: string): string =>
  path.join(path.dirname(skillsDir), `${path.basename(skillsDir)}.skill-approvals.json`);

/** 스킬 폴더의 승인 기록을 그대로 쓴다(문자열이면 깨진 기록 같은 원문). */
export function writeTestApprovals(skillsDir: string, record: ApprovalManifest | string): void {
  const file = testApprovalsFileFor(skillsDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof record === "string" ? record : JSON.stringify(record), "utf-8");
}

/** 스킬 폴더의 승인 기록 원문. 없으면 `undefined`. */
export function readTestApprovals(skillsDir: string): string | undefined {
  const file = testApprovalsFileFor(skillsDir);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined;
}
