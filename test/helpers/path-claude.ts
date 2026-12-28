/**
 * T-2316 — `claude` 를 어디서 찾아 띄우는지 보는 테스트의 자리. 임시 폴더에 해 없는 가짜 `claude` 를 두고, 어느 것이 돌았는지
 * 표시 파일의 줄로 안다. 가짜는 셸 내장 명령만 쓴다 — 자식의 `PATH` 에는 임시 폴더뿐이다.
 */
import fs from "node:fs";
import path from "node:path";
import { cleanupDir, makeTempDir } from "./temp-dir.js";

export interface ClaudePlaces {
  readonly root: string;
  /** 자식의 작업 폴더. 상대·빈 `PATH` 항목은 여기를 기준으로 읽힌다. */
  readonly workDir: string;
  /** 절대 경로로 `PATH` 에 드는 폴더와, 아무것도 없는 폴더. */
  readonly abs: string;
  readonly none: string;
  /** `file` 자리에 돌면 `mark` 와 받은 `PATH` 를 남기고 `lines` 를 내보내는 가짜를 둔다. `calls` 는 이름으로 부를 명령이다. */
  put(file: string, mark: string, lines?: readonly string[], calls?: string): void;
  /** 작업 폴더의 `claude` 와 `rel/claude` 에 "A" 를 남기는 가짜를 둔다. */
  plantInWorkDir(lines?: readonly string[]): void;
  /** 돈 가짜의 표시, 돈 순서대로. */
  ran(): readonly string[];
  /** 돈 가짜가 받은 `PATH`, 돈 순서대로 (T-2349). */
  searchPaths(): readonly string[];
  cleanup(): void;
}

export function claudePlaces(): ClaudePlaces {
  const root = makeTempDir("path-claude-");
  const [workDir, abs, none] = ["work", "abs", "none"].map((name) => path.join(root, name)) as [string, string, string];
  for (const dir of [workDir, abs, none]) fs.mkdirSync(dir);
  const marks = path.join(root, "marks");
  const searchPaths = path.join(root, "search-paths");
  const linesOf = (file: string): readonly string[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
  const put = (file: string, mark: string, lines: readonly string[] = [], calls?: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const echo = lines.map((line) => `printf '%s\\n' '${line}'\n`).join("");
    const call = calls === undefined ? "" : `${calls} </dev/null\n`;
    const record = `echo ${mark} >> '${marks}'\nprintf '%s\\n' "$PATH" >> '${searchPaths}'\n`;
    fs.writeFileSync(file, `#!/bin/sh\n${record}${call}while read -r _; do :; done\n${echo}`, { mode: 0o755 });
  };
  return {
    root,
    workDir,
    abs,
    none,
    put,
    plantInWorkDir(lines) {
      put(path.join(workDir, "claude"), "A", lines);
      put(path.join(workDir, "rel", "claude"), "A", lines);
    },
    ran: () => linesOf(marks),
    searchPaths: () => linesOf(searchPaths),
    cleanup: () => cleanupDir(root),
  };
}
