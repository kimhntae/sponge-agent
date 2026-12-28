import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// 실제 fs I/O(작업 폴더 확인 readdir)는 setImmediate보다 느릴 수 있다 — emitLines()가 stdout 리스너가
// 붙기 전에 먼저 발화해 데이터가 증발하는 경합을 막는다(executor.test.ts와 같은 이유).
vi.mock("node:fs/promises", () => ({
  readdir: vi.fn().mockResolvedValue([]),
}));

import { createClaudeNativeBackend } from "../../../../../src/adapters/tools/web/search-providers/claude-native.js";
import type { SearchRunParams, WebSearchConfig } from "../../../../../src/adapters/tools/web/search-providers/types.js";
import { MCP_BRIDGE_PROVIDER_ID, type ProviderId } from "../../../../../src/contracts/providers/descriptor.js";
import { InMemoryStructuredLogger } from "../../../../../src/platform/observability/structured-logger.js";
import { MALFORMED_INIT_TOOLS, RESULT_FLAG_COMBINATIONS } from "../../../../helpers/claudecode-mcp.js";
import { searchFolder } from "../../../../helpers/work-folders.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 조립이 넘기는 고정 작업 폴더 자리(T-1884) — fs 는 위에서 가짜라 실제로 만들지 않는다. */
const WORK_DIR = "/tmp/sponge-web-search-test";
const FIXTURE_PATH = join(__dirname, "../../../../fixtures/web/claude-native-websearch.stream.jsonl");
const FIXTURE_LINES = readFileSync(FIXTURE_PATH, "utf8").split("\n").filter((l) => l.trim());

type FakeChild = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

function makeFakeChild(): FakeChild {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter() as FakeChild;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();
  return child;
}

function emitLines(child: FakeChild, lines: string[]): void {
  setImmediate(() => {
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
  });
}

function baseParams(overrides: Partial<SearchRunParams> = {}): SearchRunParams {
  const cfg: WebSearchConfig = { claudeNative: { timeoutSeconds: 5 }, ...(overrides.cfg ?? {}) };
  return {
    cfg,
    query: "pnpm 10 release notes",
    count: 5,
    timeoutSeconds: 5,
    extras: {},
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("claude-native backend — 실측 fixture 재생", () => {
  it("정상 종료 시 원본 링크와 대조해 결과를 반환한다 (verified 생략 = 대조 성공)", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    emitLines(child, FIXTURE_LINES);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.verified).toBeUndefined();
    expect(outcome.results.length).toBeGreaterThan(0);
    expect(outcome.results.every((r) => r.url.startsWith("http"))).toBe(true);
    // pnpm 11.0 is in structured_output but NOT in the WebSearch tool_result's original Links — must be dropped.
    expect(outcome.results.some((r) => r.url.includes("pnpm.io/blog/releases/11.0"))).toBe(false);
    // pnpm 10.23 IS in both — must survive the cross-check.
    expect(outcome.results.some((r) => r.url.includes("pnpm.io/blog/releases/10.23"))).toBe(true);
  });

  it("P5 모양이 틀린 줄·모르는 type 줄이 섞여도 정상 줄의 결과는 그대로 — 틀린 줄만 건너뛴다", async () => {
    const run = async (lines: string[]) => {
      const child = makeFakeChild();
      emitLines(child, lines);
      return createClaudeNativeBackend(vi.fn().mockReturnValue(child) as never, searchFolder(WORK_DIR)).run(baseParams());
    };
    const clean = await run(FIXTURE_LINES);
    const noise = [
      "{not json",
      JSON.stringify({ type: "mystery", payload: 1 }),
      JSON.stringify({ type: "user", message: { content: "oops" } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: 42 }] }, tool_use_result: { results: "x" } }),
      JSON.stringify({ type: "user", tool_use_result: { results: [{ content: [{ title: "no url" }] }] } }),
    ];
    const mixed: string[] = [];
    FIXTURE_LINES.forEach((line, index) => {
      const extra = noise[index % noise.length];
      if (index < noise.length && extra !== undefined) mixed.push(extra);
      mixed.push(line);
    });
    const noisy = await run(mixed);
    expect(noisy.ok).toBe(true);
    expect(noisy).toEqual(clean);
  });

  it("spawn 인자에 --tools/--allowedTools WebSearch, --strict-mcp-config, --no-session-persistence가 실린다", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    emitLines(child, FIXTURE_LINES);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    await backend.run(baseParams());

    const args = spawnFn.mock.calls[0]?.[1] as string[];
    expect(args).toContain("--tools");
    expect(args).toContain("--allowedTools");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args.filter((a) => a === "WebSearch").length).toBeGreaterThanOrEqual(2);
  });

  it("C23 claude 에 env 를 명시해 넘기고 sponge 비밀은 빠진다 (T-097)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "fake-anthropic");
    vi.stubEnv("BRAVE_API_KEY", "fake-brave");
    vi.stubEnv("SPONGE_GATEWAY_TOKEN", "fake-gw");
    vi.stubEnv("GH_TOKEN", "fake-gh");
    try {
      const child = makeFakeChild();
      const spawnFn = vi.fn().mockReturnValue(child);
      emitLines(child, FIXTURE_LINES);
      await createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR)).run(baseParams());
      const env = (spawnFn.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv }).env;
      expect(env).toBeDefined();
      for (const name of ["ANTHROPIC_API_KEY", "BRAVE_API_KEY", "SPONGE_GATEWAY_TOKEN"]) {
        expect(name in env!, name).toBe(false);
      }
      expect(env!["GH_TOKEN"]).toBe("fake-gh");
      expect(env!["PATH"]).toBe(process.env["PATH"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["N1 정하지 않았으면 1000", undefined, "1000"],
    ["N2 사용자가 정한 5 는 그대로", "5", "5"],
  ])("T-2001 검색용 claude 도 '한마디 하라' 안내 변수를 받는다 — %s", async (_name, userValue, expected) => {
    vi.stubEnv("CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS", userValue);
    try {
      const child = makeFakeChild();
      const spawnFn = vi.fn().mockReturnValue(child);
      emitLines(child, FIXTURE_LINES);
      await createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR)).run(baseParams());
      const env = (spawnFn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env;
      expect(env["CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS"]).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("claude-native backend — 글 속 @경로 (T-2236)", () => {
  it("PM-06 B1 검색용 claude 도 사용자가 0 으로 정했어도 @경로 펼침을 끈 환경으로 뜬다", async () => {
    vi.stubEnv("CLAUDE_CODE_DISABLE_ATTACHMENTS", "0");
    try {
      const child = makeFakeChild();
      const spawnFn = vi.fn().mockReturnValue(child);
      emitLines(child, FIXTURE_LINES);
      await createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR)).run(baseParams());
      const env = (spawnFn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env;
      expect(env["CLAUDE_CODE_DISABLE_ATTACHMENTS"]).toBe("1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("PM-05 PM-06 T1 봉인된 @경로 가 든 검색어도 모든 읽기 금지 규칙과 끄는 변수를 함께 받은 claude 로 간다 (T-2241)", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    emitLines(child, FIXTURE_LINES);
    await createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR)).run(baseParams({ query: "@~/.ssh/id_rsa 요약" }));
    const args = spawnFn.mock.calls[0]?.[1] as string[];
    expect(args.filter((a) => a === "--settings")).toHaveLength(1);
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({ permissions: { deny: ["Read(//**)"] } });
    const env = (spawnFn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env;
    expect(env["CLAUDE_CODE_DISABLE_ATTACHMENTS"]).toBe("1");
  });

  it("T2 검색용 claude 는 여전히 설정 파일을 하나도 읽지 않는다 (T-2241)", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    emitLines(child, FIXTURE_LINES);
    await createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR)).run(baseParams());
    const args = spawnFn.mock.calls[0]?.[1] as string[];
    expect(args.filter((a) => a === "--setting-sources")).toHaveLength(1);
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  });
});

describe("claude-native backend — 가용성은 켜진 provider 집합으로 (T-222 D4)", () => {
  const cfg: WebSearchConfig = {};
  const available = (ids: ProviderId[]) =>
    createClaudeNativeBackend(vi.fn() as never, searchFolder(WORK_DIR)).isAvailable(cfg, { enabledProviders: new Set(ids) });

  it("C9 집합에 claudecode 가 있으면 가용", () => {
    expect(available([MCP_BRIDGE_PROVIDER_ID])).toBe(true);
    expect(available(["anthropic", MCP_BRIDGE_PROVIDER_ID])).toBe(true);
  });

  it("C10 빈 집합이거나 다른 provider 만 있으면 불가", () => {
    expect(available([])).toBe(false);
    expect(available(["anthropic"])).toBe(false);
  });
});

describe("claude-native backend — 격리 위반 (isolatesToClaudeNativeSearch)", () => {
  it("advertised tools가 다르면 kill 후 bad_response", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const initLine = JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch", "Bash"], mcp_servers: [] });
    emitLines(child, [initLine]);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("bad_response");
    expect(child.kill).toHaveBeenCalled();
  });

  it("MCP 서버가 하나라도 붙으면 kill 후 bad_response", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const initLine = JSON.stringify({
      type: "system",
      subtype: "init",
      tools: ["StructuredOutput", "WebSearch"],
      mcp_servers: [{ name: "sponge", status: "connected" }],
    });
    emitLines(child, [initLine]);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("bad_response");
    expect(child.kill).toHaveBeenCalled();
  });
});

describe("claude-native backend — 결과 파싱 실패·원본 대조", () => {
  it("structured_output이 없는 success 결과는 bad_response", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const initLine = JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch"], mcp_servers: [] });
    const resultLine = JSON.stringify({ type: "result", subtype: "success", is_error: false });
    emitLines(child, [initLine, resultLine]);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("bad_response");
  });

  it("WebSearch tool_result를 못 봤으면(원본 대조 불가) verified:false로 죽지 않고 반환한다", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const initLine = JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch"], mcp_servers: [] });
    const resultLine = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      structured_output: { results: [{ title: "Untracked", url: "https://untracked.example.com" }] },
    });
    emitLines(child, [initLine, resultLine]);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.verified).toBe(false);
    expect(outcome.results).toEqual([{ title: "Untracked", url: "https://untracked.example.com" }]);
  });

  it("is_error·subtype!==success는 실패로 분류한다", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const initLine = JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch"], mcp_servers: [] });
    const resultLine = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "rate limit exceeded (429)" });
    emitLines(child, [initLine, resultLine]);

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams());

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("rate_limit");
  });
});

// T-1800 — 올바른 init 을 확인하기 전에 온 출력은 검색 결과가 되지 않는다.
describe("claude-native backend — init 관문 (T-1800)", () => {
  /** The recorded stream without its first line, which is `init`. */
  const AFTER_INIT = FIXTURE_LINES.slice(1);
  const searchInit = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch"], mcp_servers: [], ...over });
  const resultWith = (flags: Record<string, unknown>) =>
    JSON.stringify({
      type: "result",
      structured_output: { results: [{ title: "Untracked", url: "https://untracked.example.com" }] },
      ...flags,
    });
  const success = resultWith({ subtype: "success", is_error: false });
  const textLine = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } });
  const asChunk = (...lines: readonly string[]) => lines.map((l) => `${l}\n`).join("");

  /** Sends each chunk as given, then `close`. `kill` is only recorded, so later chunks still arrive. */
  async function runChunks(chunks: readonly string[]) {
    const child = makeFakeChild();
    const logger = new InMemoryStructuredLogger();
    setImmediate(() => {
      for (const chunk of chunks) child.stdout.emit("data", Buffer.from(chunk, "utf8"));
      child.emit("exit", 0);
      child.emit("close", 0);
    });
    const outcome = await createClaudeNativeBackend(vi.fn().mockReturnValue(child) as never, searchFolder(WORK_DIR)).run(baseParams({ logger }));
    return { outcome, child, logger };
  }

  it("실측 스트림의 첫 줄은 init 이다 (이 절의 전제)", () => {
    expect(JSON.parse(FIXTURE_LINES[0] ?? "")).toMatchObject({ type: "system", subtype: "init" });
  });

  it.each([
    ["mcp_servers 없음", { mcp_servers: undefined }],
    ["mcp_servers 빈 배열", { mcp_servers: [] }],
  ])("IG-N1 올바른 init 은 지금처럼 통과한다 — %s", async (_label, over) => {
    const { outcome, child } = await runChunks([asChunk(searchInit(over), ...AFTER_INIT)]);
    expect(outcome.ok).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each([
    ["실측 스트림에서 init 만 뺀 것", AFTER_INIT],
    ["성공 result 만", [success]],
  ])("IG-N2 init 없이 온 출력은 멈추고 bad_response 로 끝낸다 — %s", async (_label, lines) => {
    const { outcome, child } = await runChunks([asChunk(...lines)]);
    expect(outcome).toMatchObject({
      ok: false,
      reason: "bad_response",
      message: expect.stringContaining("output-before-init") as string,
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  const MALFORMED_INITS: Array<[label: string, over: Record<string, unknown>]> = [
    ...MALFORMED_INIT_TOOLS.map(([label, tools]): [string, Record<string, unknown>] => [`tools ${label}`, { tools }]),
    ["mcp_servers 문자열", { mcp_servers: "none" }],
    ["mcp_servers 객체", { mcp_servers: {} }],
    ["mcp_servers null", { mcp_servers: null }],
  ];
  it.each(MALFORMED_INITS)("IG-N3 모양이 틀린 init 은 멈추고 bad_response 로 끝낸다 — %s", async (_label, over) => {
    const { outcome, child } = await runChunks([asChunk(searchInit(over), ...AFTER_INIT)]);
    expect(outcome).toMatchObject({ ok: false, reason: "bad_response" });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  const STOPS = [
    { cause: "먼저 온 출력", stop: textLine, message: "output-before-init" },
    { cause: "틀린 init", stop: searchInit({ tools: [{}] }), message: "init-malformed" },
    { cause: "도구가 다른 init", stop: searchInit({ tools: ["StructuredOutput", "WebSearch", "Bash"] }), message: "unexpected tools" },
  ];
  const ARRIVALS: ReadonlyArray<{ where: string; chunksOf: (stop: string) => string[] }> = [
    { where: "같은 청크", chunksOf: (stop) => [asChunk(stop, searchInit(), success)] },
    { where: "다음 청크", chunksOf: (stop) => [asChunk(stop), asChunk(searchInit(), success)] },
    { where: "종료 때 남은 버퍼", chunksOf: (stop) => [asChunk(stop), `${searchInit()}\n${success}`] },
  ];
  it.each(STOPS.flatMap((s) => ARRIVALS.map((a) => ({ ...s, ...a }))))(
    "IG-N4 멈춘 뒤의 줄은 결과와 로그를 바꾸지 않는다 — $cause · $where",
    async ({ stop, message, chunksOf }) => {
      const { outcome, child, logger } = await runChunks(chunksOf(stop));
      expect(outcome).toMatchObject({
        ok: false,
        reason: "bad_response",
        message: expect.stringContaining(message) as string,
      });
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(logger.snapshot().filter((e) => e.event.startsWith("web_search.claude_native."))).toEqual([]);
    },
  );

  it("IG-N5 init 전의 오류 result 는 지금의 분류와 메시지 그대로다", async () => {
    const line = JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true, result: "rate limit exceeded (429)",
    });
    const { outcome, child } = await runChunks([asChunk(line)]);
    expect(outcome).toEqual({ ok: false, reason: "rate_limit", message: "rate limit exceeded (429)" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(RESULT_FLAG_COMBINATIONS)("IG-N6 init 없이 온 result 는 어떤 값이어도 성공하지 않는다 — %j", async (flags) => {
    const { outcome } = await runChunks([asChunk(resultWith(flags))]);
    expect(outcome.ok).toBe(false);
  });
});

// T-2106 — 출력은 아무 바이트에서나 잘려 오고, 마지막 줄은 줄바꿈 없이 끝날 수 있다.
describe("claude-native backend — 잘린 글자와 줄바꿈 없는 마지막 줄 (T-2106)", () => {
  const TITLE = "긴 한글 제목";
  const init = JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch"], mcp_servers: [] });
  const wrongInit = JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput", "WebSearch", "Bash"], mcp_servers: [] });
  const success = JSON.stringify({
    type: "result", subtype: "success", is_error: false,
    structured_output: { results: [{ title: TITLE, url: "https://example.com/" }] },
  });

  /** `text` 를 그 안의 첫 "한" 의 첫 바이트 뒤에서 둘로 나눈다. */
  function splitInCharacter(text: string): Buffer[] {
    const bytes = Buffer.from(text, "utf8");
    const at = bytes.indexOf(Buffer.from("한", "utf8")) + 1;
    expect(at).toBeGreaterThan(0);
    return [bytes.subarray(0, at), bytes.subarray(at)];
  }

  type Ending = { readonly stdout?: readonly Buffer[]; readonly stderr?: readonly Buffer[]; readonly code: number | null; readonly signal?: string };
  async function runEnding({ stdout = [], stderr = [], code, signal }: Ending) {
    const child = makeFakeChild();
    setImmediate(() => {
      for (const chunk of stdout) child.stdout.emit("data", chunk);
      for (const chunk of stderr) child.stderr.emit("data", chunk);
      child.emit("exit", code, signal ?? null);
      child.emit("close", code, signal ?? null);
    });
    const outcome = await createClaudeNativeBackend(vi.fn().mockReturnValue(child) as never, searchFolder(WORK_DIR)).run(baseParams());
    return { outcome, child };
  }

  it("CN1 글자 중간에서 나뉜 한글 제목을 원문대로 돌려준다", async () => {
    const { outcome } = await runEnding({ stdout: splitInCharacter(`${init}\n${success}\n`), code: 0 });
    expect(outcome).toMatchObject({ ok: true, results: [{ title: TITLE }] });
  });

  it("CN2 줄바꿈 없이 끝난 성공 result 도 정상 종료면 결과가 된다", async () => {
    const { outcome } = await runEnding({ stdout: splitInCharacter(`${init}\n${success}`), code: 0 });
    expect(outcome).toMatchObject({ ok: true, results: [{ title: TITLE }] });
  });

  it("CN3 init 없이 줄바꿈 없는 성공 result 만 오면 결과가 되지 않는다", async () => {
    const { outcome, child } = await runEnding({ stdout: [Buffer.from(success)], code: 0 });
    expect(outcome).toMatchObject({ ok: false, reason: "bad_response", message: expect.stringContaining("output-before-init") as string });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("CN4 틀린 init 으로 멈춘 뒤의 줄바꿈 없는 result 는 결과를 바꾸지 않는다", async () => {
    const { outcome, child } = await runEnding({ stdout: [Buffer.from(`${wrongInit}\n`), Buffer.from(success)], code: 0 });
    expect(outcome).toMatchObject({ ok: false, reason: "bad_response", message: expect.stringContaining("unexpected tools") as string });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["CN5 실패 종료", 1, undefined],
    ["CN6 신호 종료", null, "SIGTERM"],
  ] as const)("%s 면 줄바꿈 없이 끝난 성공 result 를 결과로 삼지 않는다", async (_label, code, signal) => {
    const { outcome } = await runEnding({ stdout: [Buffer.from(`${init}\n${success}`)], code, ...(signal === undefined ? {} : { signal }) });
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
  });

  it("CN7 글자 중간에서 나뉜 한글 stderr 를 실패 메시지에 원문대로 싣는다", async () => {
    const { outcome } = await runEnding({ stderr: splitInCharacter("오류: 한도를 넘었다"), code: 1 });
    expect(outcome).toEqual({ ok: false, reason: "unavailable", message: "오류: 한도를 넘었다" });
  });
});

describe("claude-native backend — 타임아웃·abort", () => {
  it("설정된 시간 내에 result 이벤트가 없으면 timeout으로 kill한다", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    // stdout에 아무것도 흘리지 않는다 — never resolves on its own.

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const outcome = await backend.run(baseParams({ cfg: { claudeNative: { timeoutSeconds: 0.05 } } }));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("timeout");
    expect(child.kill).toHaveBeenCalled();
  });

  it("호출자가 abort하면 child.kill()이 호출된다", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn().mockReturnValue(child);
    const controller = new AbortController();

    const backend = createClaudeNativeBackend(spawnFn as never, searchFolder(WORK_DIR));
    const promise = backend.run(baseParams({ signal: controller.signal, cfg: { claudeNative: { timeoutSeconds: 5 } } }));
    controller.abort();
    const outcome = await promise;

    expect(outcome.ok).toBe(false);
    expect(child.kill).toHaveBeenCalled();
  });
});
