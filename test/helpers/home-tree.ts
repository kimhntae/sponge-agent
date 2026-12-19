import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 구조 점검 테스트의 공용 단언 둘 (run 20261014_project-structure-review §5 "공용 단언").
 * "집이 그대로다"와 "어떤 파일도 사라지지 않았다"는 이 둘로만 판정한다.
 */
export interface TreeEntry {
  path: string;
  kind: "file" | "dir" | "link" | "other";
  size: number;
  mtimeMs: number;
  /** 파일 내용의 해시. 폴더·링크는 빈 문자열. */
  hash: string;
}

const hashOf = (file: string): string => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function walk(root: string, rel: string, out: TreeEntry[]): void {
  for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
    const relPath = rel === "" ? name : `${rel}/${name}`;
    const abs = path.join(root, relPath);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      out.push({ path: relPath, kind: "link", size: 0, mtimeMs: stat.mtimeMs, hash: fs.readlinkSync(abs) });
    } else if (stat.isDirectory()) {
      // 폴더의 수정 시각은 안의 항목이 드나들면 바뀐다 — 비교에서 뺀다.
      out.push({ path: relPath, kind: "dir", size: 0, mtimeMs: 0, hash: "" });
      walk(root, relPath, out);
    } else if (stat.isFile()) {
      out.push({ path: relPath, kind: "file", size: stat.size, mtimeMs: stat.mtimeMs, hash: hashOf(abs) });
    } else {
      out.push({ path: relPath, kind: "other", size: 0, mtimeMs: 0, hash: "" });
    }
  }
}

/** 폴더 아래 전부의 경로·종류·크기·수정 시각·내용 해시. 없는 폴더는 빈 목록. */
export function snapshotTree(root: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  if (fs.existsSync(root)) walk(root, "", out);
  return out;
}

/** 파일 내용 해시의 중복 집합(정렬된 목록). 집 바로 아래의 STRUCTURE.md 는 뺀다 — 표는 고쳐지는 파일이다. */
export function contentMultiset(root: string): string[] {
  return snapshotTree(root)
    .filter((entry) => entry.kind === "file" && entry.path !== "STRUCTURE.md")
    .map((entry) => entry.hash)
    .sort();
}

/** 파일을 만들고(부모 폴더 포함) 수정 시각을 정한다. */
export function writeAged(root: string, rel: string, content: string, mtimeMs?: number): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (mtimeMs !== undefined) fs.utimesSync(abs, mtimeMs / 1000, mtimeMs / 1000);
}
