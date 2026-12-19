/**
 * 다른 프로젝트가 증류 중이어도 대화 응답이 늦어지지 않는다 — 실제 조립으로 (T-1335 — 폐기한 TC-SJOB-08 을 대신한다).
 *
 * 큐 단위 테스트(`queue.test.ts` D20·R7·I3)는 직렬화 규칙을, `system-jobs-run-end-wake.e2e.test.ts` 는 run 종결이 큐를 깨우는 선을
 * 고정한다. 여기서는 그 둘이 실제 조립에서 맞물리는 것을 본다: 프로젝트 A 의 놓친 증류가 모델 요청을 붙잡고 있는 동안(모델 작업은
 * 전 프로젝트에서 한 번에 하나) 프로젝트 B 의 대화는 기다리지 않고 응답하며, B 의 어제 요약(`prepare`)은 A 의 증류가 끝난 뒤에야 시작한다.
 *
 * 구동: A 의 `system-jobs.json` 을 2주 전으로 두고 미증류 일일 로그를 놓아 기동 첫 판정에서 증류가 돌게 한다. 증류 프롬프트에만 실리는
 * 표식이 든 모델 요청은 붙잡고, 그 밖의 요청(B 의 대화·요약)은 바로 답한다.
 *
 * 대역: 외부 호출은 나가지 않는다(Anthropic 요청은 붙잡거나 대본 답, 그 밖은 401).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { DAILY_LOG_DIR, dailyLogFileName } from "../../src/core/projects/daily-log.js";
import { DAILY_SUMMARY_MAX_CHARS } from "../../src/core/projects/daily-summary.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot, connectClient, type Booted } from "../helpers/gateway-boot.js";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 15_000, interval: 25 };
const DAY_MS = 86_400_000;
const A = "alpha";
const B = "beta";
/** Only A's undistilled log carries it, so only the distillation prompt does. */
const A_MARKER = "ALPHA-DISTILL-MARKER";
/** The last entry of B's yesterday log — the conversation prompt must carry it. */
const B_LAST_ENTRY = "BETA-LAST-ENTRY";

function sse(text: string): Response {
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: { id: "msg", type: "message", role: "assistant", model: "test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const body = events.map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

/** A's distillation model requests that arrived and wait; calling one answers it (401 — the distillation then fails and settles). */
const held: Array<() => void> = [];
/** Every other model request body, in arrival order. */
const answered: string[] = [];
let holding = true;
function releaseAll(): void {
  holding = false;
  while (held.length > 0) held.pop()!();
}
let fetchSpy: MockInstance<typeof fetch>;
beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    if (!url.startsWith(MESSAGES_URL)) return unauthorized();
    const body = String(init?.body ?? "");
    if (holding && body.includes(A_MARKER)) return new Promise<Response>((resolve) => held.push(() => resolve(unauthorized())));
    answered.push(body);
    return sse("확인했어요");
  });
});
afterAll(() => fetchSpy.mockRestore());

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  releaseAll();
  holding = true;
  answered.length = 0;
  while (cleanups.length > 0) await cleanups.pop()!();
});

const logsOf = (app: Booted, event: string) => app.logs().filter((entry) => entry.event === event);
const indexOfLog = (app: Booted, event: string, match: (entry: Record<string, unknown>) => boolean): number =>
  app.logs().findIndex((entry) => entry.event === event && match(entry));
const distillOfA = (entry: Record<string, unknown>): boolean => entry["job"] === "distill" && entry["projectId"] === A;
const summaryOfB = (entry: Record<string, unknown>): boolean => entry["job"] === "daily-summary" && entry["projectId"] === B;

function writeLog(store: ProjectStore, project: string, date: Date, lines: string[]): void {
  const logDir = path.join(store.projectDir(project), ...DAILY_LOG_DIR);
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, dailyLogFileName(date)), lines.join("\n"));
}

function writeJobState(dataDir: string, project: string, lastRunAt: Date): void {
  const file = dataLayout(dataDir).projectState(project).systemJobsFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = { lastRunAt: lastRunAt.toISOString(), consecutiveFailures: 0 };
  fs.writeFileSync(file, JSON.stringify({ version: 1, jobs: { distill: record, "structure-review": record } }));
}

describe("system jobs — 다른 프로젝트의 증류가 대화를 막지 않는다 (T-1335)", () => {
  it("A 의 증류가 모델 요청을 붙잡은 동안 B 의 대화는 응답하고, B 의 요약은 증류가 끝난 뒤 시작한다", async () => {
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" }, {
      prepare: () => {
        const dataDir = process.env["SPONGE_DATA_DIR"]!;
        const store = new ProjectStore({ dataDir });
        expect(store.createProject({ name: A, tone: "concise and natural." }).ok).toBe(true);
        expect(store.createProject({ name: B, tone: "concise and natural." }).ok).toBe(true);
        const now = Date.now();
        // A: a missed weekly round with an undistilled log; B: nothing due (its own distillation would add a second held-free request).
        writeJobState(dataDir, A, new Date(now - 14 * DAY_MS));
        writeJobState(dataDir, B, new Date(now));
        writeLog(store, A, new Date(now - 3 * DAY_MS), [`- 10:00 [note] ${A_MARKER} 선호를 적었다`]);
        // B: yesterday's log is longer than the summary cap and has no summary, so a conversation turn asks for one.
        const entries = Array.from({ length: 60 }, (_, i) => `- 10:${String(i).padStart(2, "0")} [note] entry ${String(i)} ${"x".repeat(40)}`);
        entries.push(`- 11:00 [note] ${B_LAST_ENTRY}`);
        expect(entries.join("\n").length).toBeGreaterThan(DAILY_SUMMARY_MAX_CHARS);
        writeLog(store, B, new Date(now - DAY_MS), entries);
      },
    });
    cleanups.push(async () => {
      releaseAll();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    });
    const client = await connectClient(app.port);
    cleanups.push(() => client.close());

    // A's missed distillation is running and its model request is held.
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), WAIT);
    expect(indexOfLog(app, "system_jobs.run.start", distillOfA)).toBeGreaterThanOrEqual(0);

    // B converses meanwhile.
    const sessionKey = storeSessionKey({ projectId: B, rest: CLI_MAIN_SESSION_REST });
    const init = await client.request("session.init", { sessionKey, cwd: "/tmp" });
    expect(init["ok"], JSON.stringify(init)).toBe(true);
    const reply = await client.request("agent", { message: "hello", sessionKey });
    expect(reply["ok"], JSON.stringify(reply)).toBe(true);

    // The reply came while A's distillation was still waiting on the model: it carried B's last log entry, and nothing settled.
    // `agent` acknowledges at once and the run goes on; B's model request is answered while A's is still held.
    await vi.waitFor(() => expect(answered.some((body) => body.includes(B_LAST_ENTRY))).toBe(true), WAIT);
    expect(held.length).toBeGreaterThan(0);
    const settled = (entry: Record<string, unknown>) => distillOfA(entry);
    expect(indexOfLog(app, "system_jobs.run.completed", settled)).toBe(-1);
    expect(indexOfLog(app, "system_jobs.run.failed", settled)).toBe(-1);
    // B's summary waits behind A's model job — it has not started.
    expect(indexOfLog(app, "system_jobs.run.start", summaryOfB)).toBe(-1);

    // Once A's distillation settles, B's summary starts (after it, never overlapping).
    releaseAll();
    await vi.waitFor(() => expect(indexOfLog(app, "system_jobs.run.start", summaryOfB)).toBeGreaterThanOrEqual(0), WAIT);
    const settledAt = Math.max(
      indexOfLog(app, "system_jobs.run.completed", settled),
      indexOfLog(app, "system_jobs.run.failed", settled),
    );
    expect(settledAt).toBeGreaterThanOrEqual(0);
    expect(indexOfLog(app, "system_jobs.run.start", summaryOfB)).toBeGreaterThan(settledAt);
    expect(logsOf(app, "system_jobs.run.start").filter(summaryOfB).length).toBe(1);
  }, 40_000);
});
