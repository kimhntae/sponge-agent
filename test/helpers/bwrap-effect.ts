/**
 * bwrap 계획의 **효과**를 판정하는 테스트 헬퍼 — 마운트 목록을 bwrap 의미 그대로 적용해, 어떤 경로가
 * 셸 안에서 읽히고 쓰이는지 계산한다. 계획 내부 순서를 직접 단언하지 않기 위해 둔다.
 *
 * 규칙: 마운트를 순서대로 쌓고, 경로를 덮는 **마지막** 마운트가 답이다.
 * - `--ro-bind / /` 바탕 · `--ro-bind X X` → 읽기 ✓ 쓰기 ✗
 * - `--bind X X` → 읽기 ✓ 쓰기 ✓
 * - `--symlink T X` → X 는 링크(읽기 ✓ 쓰기 ✗ — 링크 자체를 바꿀 수 없다)
 * - `--tmpfs X`(+ `--remount-ro X`) → X 아래 더 깊은 마운트가 없는 곳은 **없다**(읽기 ✗ 쓰기 ✗).
 *   X 자신은 앞선 `--perms` 가 `0111` 이면 목록 ✗(읽기 ✗), 그 밖이면 목록 ✓(읽기 ✓). 어느 쪽이든 쓰기 ✗.
 */
import path from "node:path";

export type Access = { read: boolean; write: boolean };

type Mount =
  | { kind: "bind"; dest: string; writable: boolean }
  | { kind: "symlink"; dest: string }
  | { kind: "tmpfs"; dest: string; listable: boolean };

const within = (child: string, parent: string): boolean => {
  if (parent === "/") return true;
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

export function parseMounts(args: readonly string[]): Mount[] {
  const mounts: Mount[] = [];
  let perms: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--bind" || a === "--ro-bind" || a === "--dev-bind") {
      mounts.push({ kind: "bind", dest: args[i + 2]!, writable: a === "--bind" });
      i += 2;
    } else if (a === "--symlink") {
      mounts.push({ kind: "symlink", dest: args[i + 2]! });
      i += 2;
    } else if (a === "--tmpfs") {
      mounts.push({ kind: "tmpfs", dest: args[i + 1]!, listable: perms !== "0111" });
      perms = undefined;
      i += 1;
    } else if (a === "--perms") {
      perms = args[i + 1];
      i += 1;
    } else if (a === "--remount-ro" || a === "--dev" || a === "--proc" || a === "--cap-drop" || a === "--chdir") {
      i += 1;
    }
  }
  return mounts;
}

export function effectiveAccess(args: readonly string[], target: string): Access {
  const mounts = parseMounts(args);
  for (let i = mounts.length - 1; i >= 0; i--) {
    const m = mounts[i]!;
    if (!within(target, m.dest)) continue;
    if (m.kind === "tmpfs") {
      return target === m.dest ? { read: m.listable, write: false } : { read: false, write: false };
    }
    if (m.kind === "symlink") return { read: true, write: false };
    return { read: true, write: m.writable };
  }
  return { read: true, write: false };
}

/**
 * Whether `target` is the destination of a mount of its own. A mount point refuses `rmdir` and `rename` (EBUSY under
 * a bind parent, EROFS under a read-only one; measured, T-879), so the removal of the entry itself is a mount fact,
 * not a write fact: a write root that is mounted cannot be removed even though its contents are writable.
 */
export function isMountPoint(args: readonly string[], target: string): boolean {
  return parseMounts(args).some((m) => m.dest === target);
}
