/**
 * 대화 run 이 끝나면 시스템 작업 큐가 바로 깨어난다 — 실제 조립으로 (T-927 — 폐기한 TC-SJOB-04 를 대신한다).
 *
 * `gateway-core.ts` 의 `runtime.onEvent` → `systemJobQueue.wake()` 배선을 조립 수준에서 단언한다. 큐 단위 테스트(`queue.test.ts` R6)는
 * `wake()` 를 직접 부르고, 조립 테스트는 큐·판정만 본다 — 이벤트가 `wake()` 에 닿는 선은 여기서만 닫힌다.
 *
 * 구동: 어제 일일 로그가 긴 집에서 대화 run 을 붙잡아 두면(모델 요청 보류) 그 run 의 프롬프트 조립이 `daily-summary` 를
 * `prepare` 로 요청한다 — `prepare` 는 그 프로젝트의 run 이 끝날 때까지 대기한다. 시작 기록이 run 이 도는 동안 0건이고,
 * run 이 끝난 뒤 다음 1분 판정(60초)보다 훨씬 일찍 나타나야 한다 — 그 사이를 이을 수 있는 것은 `wake()` 뿐이다.
 *
 * 대역: 외부 호출은 나가지 않는다(Anthropic 요청은 붙잡거나 401).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { DAILY_LOG_DIR, dailyLogFileName } from "../../src/core/projects/daily-log.js";
import { DAILY_SUMMARY_MAX_CHARS } from "../../src/core/projects/daily-summary.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot, connectClient, type Booted } from "../helpers/gateway-boot.js";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 15_000, interval: 25 };
const DAY_MS = 86_400_000;
const PROJECT = "alpha";

function unauthorized(): Response {
  return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

/** Model requests that arrived and are waiting; calling one answers it (401 — the run then settles). */
const held: Array<() => void> = [];
/** While true, model requests wait; once false (retries included) they are answered at once. */
let holding = false;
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
    if (url.startsWith(MESSAGES_URL) && holding) return new Promise<Response>((resolve) => held.push(() => resolve(unauthorized())));
    return unauthorized();
  });
});
afterAll(() => fetchSpy.mockRestore());

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  releaseAll();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const logsOf = (app: Booted, event: string) => app.logs().filter((entry) => entry.event === event);
const summaryStarts = (app: Booted) =>
  logsOf(app, "system_jobs.run.start").filter((entry) => entry["job"] === "daily-summary" && entry["projectId"] === PROJECT);

describe("system jobs — run 종결이 큐를 깨운다 (T-927)", () => {
  it("대화 run 이 도는 동안 대기한 작업은 시작하지 않고, run 이 끝난 직후(다음 판정 전에) 시작한다", async () => {
    let store!: ProjectStore;
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" }, {
      prepare: () => {
        store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
        expect(store.createProject({ name: PROJECT, tone: "concise and natural." }).ok).toBe(true);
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

    // Boot's catch-up pass finds no log to summarize and settles without a model call; nothing is due afterwards.
    await vi.waitFor(
      () => expect(logsOf(app, "system_jobs.run.completed").some((e) => e["job"] === "daily-summary")).toBe(true),
      WAIT,
    );
    const baseline = summaryStarts(app).length;

    // Yesterday's log is longer than the summary cap, so the next conversation turn asks for its summary.
    const logDir = path.join(store.projectDir(PROJECT), ...DAILY_LOG_DIR);
    fs.mkdirSync(logDir, { recursive: true });
    const entries = Array.from({ length: 60 }, (_, i) => `- 10:${String(i).padStart(2, "0")} entry ${String(i)} ${"x".repeat(40)}`);
    expect(entries.join("\n").length).toBeGreaterThan(DAILY_SUMMARY_MAX_CHARS);
    fs.writeFileSync(path.join(logDir, dailyLogFileName(new Date(Date.now() - DAY_MS))), entries.join("\n"));

    holding = true;
    const sessionKey = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
    // `session.init` attaches the CLI seat as the live owner — only that trust reads yesterday's log into the prompt.
    const init = await client.request("session.init", { sessionKey, cwd: "/tmp" });
    expect(init["ok"], JSON.stringify(init)).toBe(true);
    void client.request("agent", { message: "hello", sessionKey });
    // The model request is held: the run is in progress, and its prompt assembly already asked for the summary.
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), WAIT);

    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(summaryStarts(app).length).toBe(baseline);

    const releasedAt = Date.now();
    releaseAll();
    await vi.waitFor(() => expect(summaryStarts(app).length).toBe(baseline + 1), WAIT);
    // Far inside the 60s tick: only the run-ended `wake()` can have started it.
    expect(Date.now() - releasedAt).toBeLessThan(15_000);
  }, 40_000);
});
