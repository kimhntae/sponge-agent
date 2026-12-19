/**
 * TC-CC-17 을 옮긴 테스트(T-1513) — `SPONGE_DEBUG_TRANSCRIPT=1` 로 띄운 실제 Gateway 에서 claudecode 로 보낸 한 턴이
 * 그 세션의 대화 기록 파일에 `debug_prompt` 줄로 남고, 환경변수 없이 띄우면 남지 않는다.
 *
 * 단위 테스트(`executor-prompt-sent`·`runtime`·`writer`)는 고리를 하나씩 본다. 여기서는 환경변수 → writer 켜짐 → 세션 조립
 * (`memory.md`) → claudecode 실행기가 넘긴 값 → 그 세션의 jsonl 이 실제 조립으로 한 번에 이어지는지 본다.
 *
 * 대역: `claude` 는 spawn 때 PATH 로 찾는다 — PATH 를 빈 폴더로 바꿔 실제 CLI 는 뜨지 않는다. 실행기는 spawn 전에 보낼 글자를
 * 알리므로 그 턴은 실패로 끝나도 기록 줄은 남는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { renderTodayLine } from "../../src/core/projects/base-prompt.js";
import { realPrompts } from "../helpers/prompt-templates.js";
import { boot, connectClient, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";

const RUN_TIMEOUT = 30_000;
const PROJECT = "debugp";
const MARKER = "DEBUG-MARKER-17";
const MESSAGE = "T1513 debug transcript turn";
const WATCHED_ENV = ["SPONGE_DEBUG_TRANSCRIPT", "CLAUDE_CODE_PROVIDER", "PATH"] as const;
const startEnv = Object.fromEntries(WATCHED_ENV.map((name) => [name, process.env[name]]));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.unstubAllEnvs();
});

function seedProject(): void {
  const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
  expect(store.createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
  fs.writeFileSync(path.join(store.projectDir(PROJECT), "memory.md"), `# memory\n\n- ${MARKER}\n`);
}

async function launch(env: Record<string, string>): Promise<Booted> {
  const app = await boot({ CLAUDE_CODE_PROVIDER: "1", ...env }, { prepare: seedProject });
  cleanups.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  return app;
}

/** One turn in the project's CLI session with `claude` unreachable. Returns the run result. */
async function oneTurn(app: Booted): Promise<Frame> {
  const client = await connectClient(app.port);
  cleanups.push(() => client.close());
  const sessionKey = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
  const init = await client.request("session.init", { sessionKey, cwd: "/tmp" });
  expect(init["ok"], JSON.stringify(init)).toBe(true);
  const emptyBin = makeTempDir("sponge-empty-path-");
  cleanups.push(() => cleanupDir(emptyBin));
  vi.stubEnv("PATH", emptyBin);
  const accepted = await client.request("agent", { sessionKey, message: MESSAGE, maxAttempts: 1, timeoutMs: 15_000 });
  expect(accepted["ok"], JSON.stringify(accepted)).toBe(true);
  const runId = (accepted["payload"] as Frame)["runId"];
  const waited = await client.request("agent.wait", { runId, timeoutMs: 15_000 });
  return waited["payload"] as Frame;
}

/** Every line of every transcript file of the project's sessions, parsed. */
function transcriptLines(app: Booted): Array<Record<string, unknown>> {
  const dir = path.join(app.dataDir, "state", "projects", PROJECT, "sessions");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")) : [];
  return files.flatMap((name) =>
    fs
      .readFileSync(path.join(dir, name), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

const debugLines = (lines: Array<Record<string, unknown>>) => lines.filter((line) => line["type"] === "debug_prompt");
const carriesMessage = (lines: Array<Record<string, unknown>>) =>
  lines.some((line) => line["type"] !== "debug_prompt" && JSON.stringify(line).includes(MESSAGE));

describe("TC-CC-17 SPONGE_DEBUG_TRANSCRIPT — 실제 Gateway 의 claudecode 턴이 그 세션 jsonl 에 debug_prompt 로 남는다 (T-1513)", () => {
  it("D-1 켜고 띄우면 그 턴의 debug_prompt 가 1줄 — 보낸 시스템 프롬프트 원문이 memory.md 를 담고, prompt 는 <project_context> 로 시작해 이번 메시지를 담는다", { timeout: RUN_TIMEOUT }, async () => {
    const todayLine = (): string =>
      renderTodayLine(realPrompts().base, { atMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const app = await launch({ SPONGE_DEBUG_TRANSCRIPT: "1" });
    const dayBefore = todayLine();
    const result = await oneTurn(app);
    const days = [...new Set([dayBefore, todayLine()])];
    // `claude` is unreachable, so the turn itself fails — after the prompt was reported.
    expect(result["status"]).toBe("error");

    await vi.waitFor(() => expect(debugLines(transcriptLines(app))).toHaveLength(1), { timeout: 5_000 });
    const [line] = debugLines(transcriptLines(app));
    const sent = line!["sent"] as Record<string, unknown>;
    expect(sent["kind"]).toBe("prompt");
    const systemPrompt = String(sent["systemPrompt"]);
    expect(systemPrompt.length).toBeGreaterThan(200);
    // The value itself, not the temp file the CLI is handed.
    expect(systemPrompt).not.toMatch(/^\/\S+$/);
    expect(systemPrompt).toContain(MARKER);
    const prompt = String(sent["prompt"]);
    expect(prompt.startsWith("<project_context>")).toBe(true);
    expect(prompt).toContain(MESSAGE);
    // TD-12 (T-2019): today's line rides on the prompt, never on the cached system prompt.
    expect(days.reduce((sum, day) => sum + prompt.split(day).length - 1, 0)).toBe(1);
    for (const day of days) expect(systemPrompt).not.toContain(day);
    expect(line).not.toHaveProperty("message");
    expect(line).not.toHaveProperty("transcript");
  });

  it("D-2 환경변수 없이 띄우면 같은 턴에 debug_prompt 가 생기지 않는다 — 그 세션 기록 파일 자체는 이번 턴을 담는다", { timeout: RUN_TIMEOUT }, async () => {
    const app = await launch({});
    await oneTurn(app);

    await vi.waitFor(() => expect(carriesMessage(transcriptLines(app))).toBe(true), { timeout: 5_000 });
    expect(debugLines(transcriptLines(app))).toEqual([]);
  });

  it("D-3 두 기동 뒤 바꾼 환경변수가 시작 값으로 돌아와 있다", () => {
    for (const name of WATCHED_ENV) expect(process.env[name]).toBe(startEnv[name]);
  });
});
