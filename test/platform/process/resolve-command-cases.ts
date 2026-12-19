/**
 * 명령 찾기 사례표 — 제품(`src/platform/process/resolve-command.ts`)과 저장소 스크립트용 사본(`scripts/resolve-command.mjs`)이
 * 같은 표로 시험된다(`resolve-command.test.ts` · `test/tooling/resolve-command-parity.test.ts`).
 */
import fs from "node:fs";
import path from "node:path";

export interface ResolveCase {
  readonly name: string;
  readonly command: string;
  readonly searchPath: string | undefined;
  readonly expected: string;
}

/** `root` 아래에 폴더와 파일을 만들고 그것을 가리키는 사례를 준다. 파일은 자기 경로를 찍는 셸 스크립트다. */
export function resolveCases(root: string): readonly ResolveCase[] {
  const dir = (name: string): string => {
    const d = path.join(root, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const put = (d: string, file: string, mode = 0o755): string => {
    const f = path.join(d, file);
    fs.writeFileSync(f, '#!/bin/sh\necho "$0"\n', { mode });
    return f;
  };
  const [none, a, b, asDir, plain, linked, broken] = ["none", "a", "b", "as-dir", "plain", "linked", "broken"].map(dir) as [
    string, string, string, string, string, string, string,
  ];
  const inA = put(a, "both");
  put(b, "both");
  const tool = put(b, "tool");
  dir("as-dir/tool");
  put(plain, "tool", 0o644);
  fs.symlinkSync(tool, path.join(linked, "tool"));
  fs.symlinkSync(path.join(root, "gone"), path.join(broken, "tool"));
  const missing = path.join(root, "no-such-folder");
  return [
    { name: "R-1 뒤 폴더에만 있으면 그 절대 경로", command: "tool", searchPath: `${none}:${missing}:${b}`, expected: tool },
    { name: "R-2 여러 곳에 있으면 앞의 것", command: "both", searchPath: `${a}:${b}`, expected: inA },
    { name: "R-3 같은 이름의 디렉토리는 건너뛴다", command: "tool", searchPath: `${asDir}:${b}`, expected: tool },
    { name: "R-4 실행할 수 없는 파일은 건너뛴다", command: "tool", searchPath: `${plain}:${b}`, expected: tool },
    { name: "R-5 어디에도 없으면 이름 그대로", command: "tool", searchPath: `${none}:${a}`, expected: "tool" },
    { name: "R-6 PATH 가 비면 이름 그대로", command: "tool", searchPath: "", expected: "tool" },
    { name: "R-7 / 가 든 이름은 그대로 — 절대 경로", command: "/no/such/tool", searchPath: b, expected: "/no/such/tool" },
    { name: "R-7 / 가 든 이름은 그대로 — 상대 경로", command: "./tool", searchPath: b, expected: "./tool" },
    { name: "R-8 상대 항목을 먼저 만나면 이름 그대로", command: "tool", searchPath: `rel:${b}`, expected: "tool" },
    { name: "R-8 빈 항목을 먼저 만나면 이름 그대로", command: "tool", searchPath: `${none}::${b}`, expected: "tool" },
    { name: "R-8 상대 항목 앞에서 찾으면 그 경로", command: "tool", searchPath: `${b}:rel`, expected: tool },
    { name: "R-9 심볼릭 링크는 링크 경로 그대로", command: "tool", searchPath: `${linked}:${b}`, expected: path.join(linked, "tool") },
    { name: "R-9 깨진 링크는 건너뛴다", command: "tool", searchPath: `${broken}:${b}`, expected: tool },
  ];
}
