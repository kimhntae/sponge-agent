/**
 * `detectManagedFileTargets` (T-787) — 명령이 부른 관리 파일 전부, (프로젝트, 파일) 한 쌍마다 한 번, 낱말 순서.
 */
import { describe, expect, it } from "vitest";
import {
  detectManagedFileTarget,
  detectManagedFileTargets,
  detectRepoDocTarget,
  managedWriteTargets,
} from "../../../src/core/security/project-path-command.js";

const p = (project: string, file: string): string => `~/.sponge/projects/${project}/${file}`;

/** One function for the write watch and the managed-names policy (T-1718, run 20261127_bundle-g1 §5 MT). */
describe("T-1718 managedWriteTargets", () => {
  const abs = (project: string, file: string): string => `/home/u/.sponge/projects/${project}/${file}`;
  const write = (path: string) => ({ path, mode: "write" as const, content: "x" });

  it("MT-1 bash 명령이 부른 관리 파일", () => {
    expect(managedWriteTargets(`echo x >> ${p("a", "PROJECT.md")}`, undefined)).toEqual([{ projectId: "a", file: "PROJECT.md" }]);
  });

  it("MT-2 파일 도구가 쓰는 관리 파일 경로", () => {
    expect(managedWriteTargets(undefined, [write(abs("a", "memory.md"))])).toEqual([{ projectId: "a", file: "memory.md" }]);
  });

  it("MT-3 같은 관리 파일은 한 번", () => {
    expect(managedWriteTargets(`cat ${p("a", "todo.md")} >> ${p("a", "todo.md")}`, undefined)).toEqual([
      { projectId: "a", file: "todo.md" },
    ]);
    expect(managedWriteTargets(undefined, [write(abs("a", "todo.md")), write(abs("a", "todo.md"))])).toEqual([
      { projectId: "a", file: "todo.md" },
    ]);
  });

  it("MT-4 관리 파일이 아닌 쓰기·읽기·빈 입력은 빈 목록", () => {
    expect(managedWriteTargets("ls -la", undefined)).toEqual([]);
    expect(managedWriteTargets(undefined, [write(abs("a", "notes/x.md"))])).toEqual([]);
    expect(managedWriteTargets(undefined, [{ path: abs("a", "PROJECT.md"), mode: "read" }])).toEqual([]);
    expect(managedWriteTargets(undefined, undefined)).toEqual([]);
  });

  it("MT-5 두 프로젝트의 관리 파일은 프로젝트마다 나온다", () => {
    expect(managedWriteTargets(`cp ${p("a", "todo.md")} ${p("b", "memory.md")}`, undefined).map((t) => t.projectId)).toEqual(["a", "b"]);
  });
});

describe("T-787 detectManagedFileTargets", () => {
  it("T1 두 관리 파일을 낱말 순서대로 돌려준다", () => {
    expect(detectManagedFileTargets(`cp ${p("a", "todo.md")} ${p("b", "memory.md")}`)).toEqual([
      { projectId: "a", file: "todo.md" },
      { projectId: "b", file: "memory.md" },
    ]);
  });

  it.each(["ls /tmp", "cat README.md", "cat ~/.sponge/projects/a/memory/2026-07-06.md"])(
    "T2 %j — 관리 파일이 없으면 빈 배열",
    (command) => {
      expect(detectManagedFileTargets(command)).toEqual([]);
    },
  );

  it("T3 같은 파일을 두 번 불러도 한 번", () => {
    expect(detectManagedFileTargets(`echo x >> ${p("a", "todo.md")}; echo y >> ${p("a", "todo.md")}`)).toEqual([
      { projectId: "a", file: "todo.md" },
    ]);
  });

  it("T4 같은 프로젝트의 다른 파일은 따로", () => {
    expect(detectManagedFileTargets(`cat ${p("a", "PROJECT.md")} > ${p("a", "STRUCTURE.md")}`)).toEqual([
      { projectId: "a", file: "PROJECT.md" },
      { projectId: "a", file: "STRUCTURE.md" },
    ]);
  });

  it("T5 대소문자 변형은 정식 이름 하나로 합친다", () => {
    expect(detectManagedFileTargets(`cat ${p("a", "todo.md")} > ${p("a", "TODO.MD")}`)).toEqual([
      { projectId: "a", file: "todo.md" },
    ]);
  });

  it.each([
    `echo x > ${p("a", "memory.md")}`,
    `echo x | tee ${p("a", "todo.md")}`,
    `cp /tmp/x ${p("a", "PROJECT.md")}`,
    `cat $(echo ${p("a", "STRUCTURE.md")})`,
    `bash -c "echo x >> ${p("a", "todo.md")}"`,
    "ls -la",
  ])("T6 %j — 대상이 하나 이하면 detectManagedFileTarget 과 같다", (command) => {
    const one = detectManagedFileTarget(command);
    expect(detectManagedFileTargets(command)).toEqual(one ? [one] : []);
  });
});

describe("T-1621 detectRepoDocTarget — `옵션=경로` 낱말", () => {
  it.each([
    ["dd if=/dev/zero of=CLAUDE.md", "CLAUDE.md"],
    ["tool --file=AGENTS.md", "AGENTS.md"],
  ])("T-1621 A8 %j 는 띄어 쓴 꼴과 같은 문서를 가리킨다", (command, file) => {
    expect(detectRepoDocTarget(command)).toEqual({ file });
    expect(detectRepoDocTarget(command.replace(/=(?=[^=]*$)/, " "))).toEqual({ file });
  });
});

/** 래퍼·경로 표기 뒤 tee 도 저장소 문서를 찾는다 — 고정 (T-1885 §5 RD-1, 코드 변경 없음). */
describe("T-1885 detectRepoDocTarget — 래퍼·경로 표기 뒤 tee", () => {
  const shapes = [
    (x: string) => `/usr/bin/tee ${x}`,
    (x: string) => `env tee ${x}`,
    (x: string) => `nice tee ${x}`,
    (x: string) => `A=1 tee ${x}`,
    (x: string) => `(env tee ${x})`,
  ];
  it.each(shapes.flatMap((shape) => ["CLAUDE.md", "AGENTS.md"].map((file) => [shape(`/repo/${file}`), file] as const)))(
    "RD-1 %j 는 %s 를 찾는다",
    (command, file) => {
      expect(detectRepoDocTarget(command)).toEqual({ file });
    },
  );
});
