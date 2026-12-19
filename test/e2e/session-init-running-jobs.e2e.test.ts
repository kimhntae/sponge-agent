/**
 * session.init 이 지금 도는 시스템 작업을 실어 보낸다 — 실제 조립으로 (T-184, run 20261026_status-bar-init-snapshot §5 E-1·E-2).
 *
 * 연결 전에 시작한 작업은 `systemJobActivity started` 를 놓친다. 그래서 응답이 그 순간의 목록을 싣는다.
 * E-2 는 **붙잡아 둔 run** 으로 구동한다: 오래된 파일을 심은 집으로 띄우면 구조 점검 따라잡기 회차가 돌고,
 * `fetch` 대역이 그 모델 요청을 풀 때까지 응답을 미룬다 — 요청이 도착했다면 그 작업은 지금 도는 중이다.
 *
 * 대역: 외부 호출은 나가지 않는다(Anthropic 요청은 붙잡거나 401).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot, connectClient, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { structureMdWith } from "../helpers/structure-table.js";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 15_000, interval: 25 };
const OLD = (Date.now() - 200 * 24 * 60 * 60 * 1000) / 1000;
const keyOf = (projectId: string) => storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });

function unauthorized(): Response {
  return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

/** Model requests that arrived and are waiting; calling one answers it (401 — the run then settles). */
const held: Array<() => void> = [];
/** While true, model requests wait; once false (retries included) they are answered at once. */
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
    if (url.startsWith(MESSAGES_URL) && holding) return new Promise<Response>((resolve) => held.push(() => resolve(unauthorized())));
    return unauthorized();
  });
});
afterAll(() => fetchSpy.mockRestore());

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  // Let every held request go so shutdown does not wait on it.
  releaseAll();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function launch(env: Record<string, string>, prepare?: () => void): Promise<Booted> {
  holding = true;
  const app = await boot(env, prepare ? { prepare } : {});
  cleanups.push(async () => {
    releaseAll();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  return app;
}

async function connect(app: Booted) {
  const client = await connectClient(app.port);
  cleanups.push(() => client.close());
  return client;
}

type Running = Array<{ job: string; projectId?: string }>;

async function runningOf(client: Awaited<ReturnType<typeof connect>>, sessionKey: string): Promise<Running | undefined> {
  const response = await client.request("session.init", { sessionKey, cwd: "/tmp" });
  expect(response["ok"], JSON.stringify(response)).toBe(true);
  return (response["payload"] as Frame)["runningSystemJobs"] as Running | undefined;
}

/** `SPONGE_DATA_DIR` 가 임시 폴더를 가리킬 때(boot 의 prepare) 프로젝트를 만든다. `stale` 이면 구조 점검이 밀린 집. */
function seedProject(name: string, stale: boolean): void {
  const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
  expect(store.createProject({ name, tone: "concise and natural." }).ok).toBe(true);
  if (!stale) return;
  const home = store.projectDir(name);
  fs.mkdirSync(path.join(home, "docs"), { recursive: true });
  fs.writeFileSync(path.join(home, "STRUCTURE.md"), structureMdWith(["docs"]));
  fs.writeFileSync(path.join(home, "docs", "old.md"), "OLD");
  fs.utimesSync(path.join(home, "docs", "old.md"), OLD, OLD);
}

const logsOf = (app: Booted, event: string) => app.logs().filter((entry) => entry.event === event);

describe("session.init — 지금 도는 시스템 작업 (T-184)", () => {
  it("E-1 도는 작업이 없으면 runningSystemJobs 는 빈 배열로 실린다 (필드가 빠지지 않는다)", async () => {
    const app = await launch({}, () => seedProject("alpha", false));
    const client = await connect(app);
    // A global job may still be catching up right after boot; once it settles the snapshot is empty.
    await vi.waitFor(async () => expect(await runningOf(client, keyOf("alpha"))).toEqual([]), WAIT);
  }, 30_000);

  it("E-2 도는 동안 그 프로젝트 키로 연 응답에만 있고, 다른 프로젝트 키에는 없고, 끝난 뒤에는 없다", async () => {
    const app = await launch({ ANTHROPIC_API_KEY: "sk-ant-fake" }, () => {
      seedProject("alpha", true);
      seedProject("beta", false);
    });
    // The catch-up structure review reached the model: it is running now and stays so until released.
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), WAIT);
    const client = await connect(app);

    expect(await runningOf(client, keyOf("alpha"))).toEqual(
      expect.arrayContaining([{ job: "structure-review", projectId: "alpha" }]),
    );
    const other = await runningOf(client, keyOf("beta"));
    expect(Array.isArray(other)).toBe(true);
    expect(other!.filter((entry) => entry.projectId === "alpha")).toEqual([]);

    releaseAll();
    await vi.waitFor(
      // The model answers 401, so the run may settle as failed; either way it is no longer running.
      () => expect([...logsOf(app, "system_jobs.run.completed"), ...logsOf(app, "system_jobs.run.failed")]).toEqual(
        expect.arrayContaining([expect.objectContaining({ job: "structure-review", projectId: "alpha" })]),
      ),
      WAIT,
    );
    const after = await runningOf(client, keyOf("alpha"));
    expect(after!.filter((entry) => entry.job === "structure-review" && entry.projectId === "alpha")).toEqual([]);
  }, 30_000);
});
