/**
 * T-2316 — 실행기는 `claude` 를 `PATH` 의 절대 경로 항목에서만 찾아 띄운다. 상대·빈 항목은 자식의 작업 폴더 기준으로 읽히므로
 * 건너뛴다. `spawn` 을 대역하지 않는다 — 무엇이 도는지는 OS 가 정하기 때문이다. 실제 `claude` 는 `PATH` 에 없어 뜰 수 없다.
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { claudePlaces, type ClaudePlaces } from "../../../helpers/path-claude.js";

const ANSWER = [
  claudeInitLine(),
  JSON.stringify({ type: "result", subtype: "success", result: "ok", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }),
];
const CLI_MISSING = /claude CLI를 찾을 수 없습니다/;

let places: ClaudePlaces;
beforeEach(() => {
  places = claudePlaces();
  vi.stubEnv("HOME", places.root);
});
afterEach(() => {
  vi.unstubAllEnvs(); // 워커 프로세스를 다른 파일과 함께 쓴다
  places.cleanup();
});

const executor = () => new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });
const input = (workingDir: string): AttemptInput => ({
  runId: "run-1",
  sessionId: "sess-1",
  attempt: 1,
  provider: "claudecode",
  model: "cc-haiku",
  history: [],
  turn: "hello",
  sessionKey: normalizeStoreSessionKey("project:main:test"),
  abortSignal: new AbortController().signal,
  workingDir,
});
const putInAbs = (): void => places.put(path.join(places.abs, "claude"), "B", ANSWER);

describe("claude 를 찾는 자리 (T-2316)", () => {
  it.each([
    ["상대 항목", "rel:"],
    ["빈 항목", ":"],
  ])("PM-35 L-1 작업 폴더의 파일을 띄우지 않는다 — %s이 앞에 있다", async (_name, before) => {
    places.plantInWorkDir(ANSWER);
    putInAbs();
    vi.stubEnv("PATH", `${before}${places.abs}`);
    await executor().execute(input(places.workDir));
    expect(places.ran()).toEqual(["B"]);
  });

  it("L-2 절대 항목에 없으면 작업 폴더에 있어도 CLI 없음이다", async () => {
    places.plantInWorkDir(ANSWER);
    vi.stubEnv("PATH", `rel::${places.none}`);
    await expect(executor().execute(input(places.workDir))).rejects.toThrow(CLI_MISSING);
    expect(places.ran()).toEqual([]);
  });

  it.each([
    ["L-3 claude 는 있다", true],
    ["L-4 claude 도 없다", false],
  ])("작업 폴더가 없으면 폴더가 없다고 알린다 — %s", async (_name, installed) => {
    if (installed) putInAbs();
    vi.stubEnv("PATH", places.abs);
    const gone = path.join(places.root, "gone");
    await expect(executor().execute(input(gone))).rejects.toThrow(`작업 폴더를 찾을 수 없습니다: ${gone}`);
    expect(places.ran()).toEqual([]);
  });

  it("L-5 뜬 뒤 설치해도 같은 실행기가 찾는다", async () => {
    vi.stubEnv("PATH", `rel::${places.abs}`);
    const ex = executor();
    await expect(ex.execute(input(places.workDir))).rejects.toThrow(CLI_MISSING);
    putInAbs();
    await ex.execute(input(places.workDir));
    expect(places.ran()).toEqual(["B"]);
  });

  it("PM-35 S-1 T-2349 자식이 받는 PATH 에는 절대 경로 항목만 있다", async () => {
    putInAbs();
    vi.stubEnv("PATH", `rel::${places.abs}:.`);
    await executor().execute(input(places.workDir));
    expect(places.searchPaths()).toEqual([places.abs]);
  });
});
