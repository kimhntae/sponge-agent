import path from "node:path";
import type { ProtectedTarget } from "../../../src/core/security/protected-paths.js";
import { personalLayerPaths, PERSONAL_LAYER_ENTRIES } from "../../../src/core/projects/personal-layer.js";

/**
 * 가드레일 G3 — "에이전트가 읽거나 써야 하는 진입점" 목록.
 *
 * protected set(config·hooks·manifest·tool-policy)이 이 목록과 겹치면 안 된다. 진입점은
 * 보호 트리 **밖**에 둔다 — 트리 안 carve-out은 설계로 금지다.
 *
 * 새 deny 규칙·protected 대상을 추가할 때 에이전트가 새로 읽거나 써야 하는 경로가 생겼다면
 * 여기에 한 줄 더한다. 개인층은 `PERSONAL_LAYER_ENTRIES`(단일 정의)에서 파생하므로 복제하지 않는다.
 */

export type Entrypoint = {
  readonly label: string;
  readonly path: string;
};

export type Collision = {
  readonly entry: Entrypoint;
  /** "path"=경로 판정, "mutation"=그 경로에 대한 쓰기 명령 판정. */
  readonly via: "path" | "mutation";
  readonly target: ProtectedTarget;
  /** 걸린 입력 문자열(경로 또는 명령). */
  readonly input: string;
};

export type PathClassifier = (filePath: string) => ProtectedTarget | null;
export type CommandClassifier = (command: string) => ProtectedTarget | null;

const SAMPLE_HOME = "/home/u/.sponge";
export const SAMPLE_PROJECT_DIR = path.join(SAMPLE_HOME, "projects", "demo");
export const SAMPLE_SKILLS_DIR = path.join(SAMPLE_HOME, "skills");

/** 개인층 — `PERSONAL_LAYER_ENTRIES`에서 파생. */
export const PERSONAL_LAYER_ENTRYPOINTS: readonly Entrypoint[] = personalLayerPaths(SAMPLE_PROJECT_DIR).map(
  (p) => ({ label: `개인층 ${path.basename(p)}`, path: p }),
);

/** 스킬 진입점 — 단순명과 하이픈 포함명. */
export const SKILL_ENTRYPOINTS: readonly Entrypoint[] = ["git-helper", "notes"].map((name) => ({
  label: `스킬 ${name}`,
  path: path.join(SAMPLE_SKILLS_DIR, name, "SKILL.md"),
}));

/** 개발 시 색인 — 보호 트리 밖으로 꺼낸 좌표표(스펙 §2.5). */
export const DEV_INDEX_ENTRYPOINTS: readonly Entrypoint[] = [{ label: "개발 색인 dev/journal.md", path: "dev/journal.md" }];

export const ALL_ENTRYPOINTS: readonly Entrypoint[] = [
  ...PERSONAL_LAYER_ENTRYPOINTS,
  ...SKILL_ENTRYPOINTS,
  ...DEV_INDEX_ENTRYPOINTS,
];

/**
 * 옛 알려진 충돌 — `hooks` 를 위치 무관으로 맞추던 때의 과잉 매칭. T-1234 부터 훅은 `config/hooks` 만 보호하므로
 * 이 경로는 보호 대상이 아니다(T7 이 그 값을 고정한다). 진입점이 아니라 리소스 경로만 둔다. 진입점 목록과 섞지 않는다.
 */
export const KNOWN_COLLISIONS: readonly { readonly path: string; readonly target: ProtectedTarget }[] = [
  { path: path.join(SAMPLE_SKILLS_DIR, "x", "hooks", "a.sh"), target: "hooks" },
];

/** 진입점에 쓰기를 가하는 대표 명령 5종. */
export function writeCommandsFor(target: string): string[] {
  return [
    `echo x >> ${target}`,
    `tee ${target}`,
    `sed -i s/a/b/ ${target}`,
    `cp /tmp/tmp.md ${target}`,
    `mv /tmp/tmp.md ${target}`,
  ];
}

export { PERSONAL_LAYER_ENTRIES };

/**
 * 진입점 × protected 판정 교차 검사. 분류기를 인자로 받으므로 가짜 분류기로 검사기 자체를 검증할 수 있다.
 */
export function findCollisions(
  entries: readonly Entrypoint[],
  classifyPath: PathClassifier,
  classifyMutation: CommandClassifier,
): Collision[] {
  const found: Collision[] = [];
  for (const entry of entries) {
    const byPath = classifyPath(entry.path);
    if (byPath) found.push({ entry, via: "path", target: byPath, input: entry.path });
    for (const command of writeCommandsFor(entry.path)) {
      const byMutation = classifyMutation(command);
      if (byMutation) found.push({ entry, via: "mutation", target: byMutation, input: command });
    }
  }
  return found;
}
