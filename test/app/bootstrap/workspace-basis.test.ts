/**
 * test/app/bootstrap/workspace-basis.test.ts
 *
 * 세션의 **상대경로 해석 기준**이 하나인지 지킨다 (2026-09-20).
 *
 * 이 파일의 제1 원칙: **프로덕션이 부르는 대로 부른다.** 기준을 테스트가 직접 손에 들고
 * `declarePathsFor(..., { workingDir })`로 넘기면, 조립부가 그 값을 안 넘기는 결함은 영원히
 * 안 잡힌다 — 그게 정확히 2026-09-20 이전의 상태였다(테스트 11곳 전부 옵션을 명시했고
 * 프로덕션 경로는 아무도 밟지 않았다).
 *
 * 제2 원칙: **세션 루트는 반드시 `process.cwd()`가 아닌 임시 디렉토리다.** 둘이 같으면
 * 기준이 틀려도 테스트가 통과한다.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import { fakeToolSession, toolEnv } from "../../helpers/tool-session.js";
import { declareForAttempt } from "../../../src/adapters/providers/_common/tool-executor.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "wsbasis-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 조립부가 세션 기준을 채우는 것과 같은 모양. 기준은 여기 한 번만 등장한다. */
function registry() {
  return createToolRegistry(toolEnv(), fakeToolSession({ workingDir: root }));
}

function attempt(): AttemptInput {
  return {
    runId: "r1",
    attempt: 1,
    model: "m",
    history: [] as AttemptInput["history"], turn: "hi",
    sessionKey: "project:daily:cli:main",
    abortSignal: new AbortController().signal,
    workingDir: root,
  } as AttemptInput;
}

describe("T1 — 상대경로가 세션 루트를 기준으로 해석된다 (프로덕션 경로)", () => {
  it("T1-a: write_file의 상대경로가 세션 루트 안에 떨어진다", async () => {
    await registry().executeTool("write_file", { path: "wsbasis-probe.md", content: "본문" }, new AbortController().signal);
    expect(existsSync(path.join(root, "wsbasis-probe.md"))).toBe(true);
    // 게이트웨이를 띄운 자리(= process.cwd())에는 만들어지지 않아야 한다.
    // 파일명은 저장소에 없는 것이어야 한다 — macOS는 대소문자를 무시하므로
    // `todo.md`로 두면 저장소의 `TODO.md`에 걸려 이 단언이 거짓 양성이 된다.
    expect(existsSync(path.join(process.cwd(), "wsbasis-probe.md"))).toBe(false);
  });

  it("T1-b: read_file의 상대경로도 같은 기준을 쓴다", async () => {
    writeFileSync(path.join(root, "a.txt"), "안녕");
    const out = await registry().executeTool("read_file", { path: "a.txt" }, new AbortController().signal);
    expect(String(out)).toContain("안녕");
  });

  it("T1-c: 세션 루트는 process.cwd()와 달라야 이 테스트가 의미를 갖는다", () => {
    expect(root).not.toBe(realpathSync(process.cwd()));
  });
});

describe("T2 — 선언한 경로와 실제로 건드린 경로가 같다 (발산 탐지)", () => {
  const cases: Array<{ name: string; arg: string }> = [
    { name: "상대경로", arg: "x.txt" },
    { name: "./ 접두", arg: "./y.txt" },
    { name: "하위의 ..", arg: "sub/../z.txt" },
  ];

  for (const c of cases) {
    it(`T2-${c.name}: 신고 경로 == 실제 생성 경로`, async () => {
      const call = { name: "write_file", input: { path: c.arg, content: "B" } };
      // 프로덕션과 같은 합성 — 기준은 AttemptInput에서 온다.
      const declared = declareForAttempt(call, attempt());
      expect(declared).toHaveLength(1);

      await registry().executeTool(call.name, call.input, new AbortController().signal);

      const declaredPath = declared![0]!.path;
      expect(existsSync(declaredPath)).toBe(true);
      expect(readFileSync(declaredPath, "utf8")).toBe("B");
      // 신고가 세션 루트 안이어야 경계 판정이 의미를 갖는다.
      expect(declaredPath.startsWith(root + path.sep)).toBe(true);
    });
  }

  it("T2-절대경로: 기준과 무관하게 그대로 신고한다", () => {
    const abs = path.join(root, "abs.txt");
    const declared = declareForAttempt({ name: "read_file", input: { path: abs } }, attempt());
    expect(declared).toEqual([{ path: abs, mode: "read", asWritten: abs }]);
  });
});

describe("T15 — 파일 도구 6종이 상대경로로 동작한다 (G1)", () => {
  it("write/read/edit/glob/grep/delete 가 전부 세션 루트 안에서 해석된다", async () => {
    const reg = registry();
    const sig = new AbortController().signal;

    await reg.executeTool("write_file", { path: "g1.txt", content: "hello" }, sig);
    expect(String(await reg.executeTool("read_file", { path: "g1.txt" }, sig))).toContain("hello");

    await reg.executeTool("edit_file", { path: "g1.txt", old_string: "hello", new_string: "world" }, sig);
    expect(readFileSync(path.join(root, "g1.txt"), "utf8")).toContain("world");

    expect(String(await reg.executeTool("glob", { pattern: "*.txt" }, sig))).toContain("g1.txt");
    expect(String(await reg.executeTool("grep", { pattern: "world" }, sig))).toContain("g1.txt");

    await reg.executeTool("delete_file", { path: "g1.txt" }, sig);
    expect(existsSync(path.join(root, "g1.txt"))).toBe(false);
  });
});

describe("T14 — 기준이 없으면 fail-closed", () => {
  it("AttemptInput.workingDir 미설정 → 경로 도구의 선언은 []", () => {
    const noBasis = { ...attempt(), workingDir: undefined } as AttemptInput;
    expect(declareForAttempt({ name: "read_file", input: { path: "a.txt" } }, noBasis)).toEqual([]);
  });

  it("AttemptInput.workingDir 미설정 → 면제 도구는 그대로 통과", () => {
    const noBasis = { ...attempt(), workingDir: undefined } as AttemptInput;
    expect(declareForAttempt({ name: "bash", input: { command: "ls" } }, noBasis)).toBeUndefined();
  });
});
