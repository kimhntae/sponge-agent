/**
 * 구조 점검 — 실제 조립으로 한 바퀴 (명세 WM-04, run 20261014_project-structure-review §5 Q4·Q5·Q6·N5).
 *
 * 오래된 파일이 있는 집으로 Gateway 를 띄우면 따라잡기 회차가 돈다(점검한 적이 없으므로 밀린 것이다). 모델은 `fetch`
 * 대역이 받아 계획 JSON 을 스트림으로 답한다. 회차 직후 집은 그대로이고, 알림은 창이 없어 보관함에 쌓였다가 다음
 * `session.init` 에 한 번 온다. 그 뒤 `structure.*` RPC 로 보기·적용·되돌리기를 끝까지 간다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { MissedNotificationSchema } from "../../src/contracts/gateway/missed-notifications.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { RESERVED_ENTRIES } from "../../src/core/projects/file-contracts.js";
import { deriveReviewFacts, validateStructurePlan } from "../../src/core/projects/structure-review.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { surveyHome } from "../../src/platform/projects/home-survey.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { StructureReviewStore } from "../../src/platform/projects/structure-review-store.js";
import { boot, connectClient, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { contentMultiset, snapshotTree } from "../helpers/home-tree.js";
import { structureMdWith } from "../helpers/structure-table.js";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 15_000, interval: 25 };
const OLD = (Date.now() - 200 * 24 * 60 * 60 * 1000) / 1000;
const KEY = storeSessionKey({ projectId: "alpha", rest: CLI_MAIN_SESSION_REST });
const PLAN = JSON.stringify({ ops: [{ kind: "archive", path: "docs/old.md", reason: "오래됨" }] });
const SHALLOW = new Set(RESERVED_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name));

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

const requests: string[] = [];
let fetchSpy: MockInstance<typeof fetch>;
beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    if (url.startsWith(MESSAGES_URL)) {
      requests.push(String(init?.body ?? ""));
      return sse(PLAN);
    }
    return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  });
});
afterAll(() => fetchSpy.mockRestore());

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  requests.length = 0;
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** `SPONGE_DATA_DIR` 가 이미 임시 폴더를 가리킬 때(boot 의 prepare) 프로젝트 하나와 오래된 파일을 심는다. */
function seedProject(): string {
  const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
  expect(store.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
  const home = store.projectDir("alpha");
  fs.mkdirSync(path.join(home, "docs"), { recursive: true });
  fs.writeFileSync(path.join(home, "STRUCTURE.md"), structureMdWith(["docs"]));
  fs.writeFileSync(path.join(home, "docs", "old.md"), "OLD-CONTENT");
  fs.utimesSync(path.join(home, "docs", "old.md"), OLD, OLD);
  fs.writeFileSync(path.join(home, "docs", "new.md"), "NEW");
  return home;
}

async function launch(env: Record<string, string>, prepare: () => void): Promise<Booted> {
  const app = await boot(env, { prepare });
  cleanups.push(async () => {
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
const textOf = (response: Frame): string => String((response["payload"] as Frame | undefined)?.["text"] ?? JSON.stringify(response));
const logsOf = (app: Booted, event: string) => app.logs().filter((entry) => entry.event === event);

describe("구조 점검 — 실제 조립", () => {
  it("WM-04 시스템 큐로 돈 주간 점검 직후 집 파일 목록이 점검 전과 같다 — 알림 → 보기 → 적용 → 되돌리기까지", async () => {
    let home = "";
    let before: ReturnType<typeof snapshotTree> = [];
    const app = await launch({ ANTHROPIC_API_KEY: "sk-ant-fake" }, () => {
      home = seedProject();
      before = snapshotTree(home);
    });
    await vi.waitFor(() => expect(logsOf(app, "project.structure_review.proposed")).toHaveLength(1), WAIT);
    // 점검은 사용자 예약이 아니라 시스템 작업 큐가 돌렸다 — 실행 기록이 큐의 로그와 프로젝트 이력 파일에 남는다.
    await vi.waitFor(() => expect(logsOf(app, "system_jobs.run.completed")).toEqual(expect.arrayContaining([expect.objectContaining({ job: "structure-review", projectId: "alpha", outcome: "done" })])), WAIT);
    expect(logsOf(app, "cron.job.registered").filter((entry) => String(entry["jobId"]).startsWith("maintenance:"))).toEqual([]);
    const history = fs.readFileSync(dataLayout(app.dataDir).projectState("alpha").systemJobRunsFile, "utf-8");
    expect(history).toContain('"job":"structure-review"');

    // 회차 직후 — 집은 그대로다.
    expect(snapshotTree(home)).toEqual(before);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("docs/old.md");
    expect(requests[0]).not.toContain("OLD-CONTENT");

    // 알림 — 열린 창이 없어 보관함에 쌓였고, 다음 session.init 에 한 번 온다.
    await vi.waitFor(() => expect(logsOf(app, "gateway.oob.queued_missed")).toMatchObject([{ projectId: "alpha", kind: "notice" }]), WAIT);
    const client = await connect(app);
    const init = (await client.request("session.init", { sessionKey: KEY, cwd: "/tmp", wantsMissed: true }))["payload"] as Frame;
    const missed = init["missed"] as { items: Array<Record<string, unknown>> };
    expect(missed.items).toEqual([expect.objectContaining({ kind: "notice", sessionKey: KEY })]);
    expect(String(missed.items[0]!["text"])).toContain("/structure");

    const multiset = contentMultiset(home);
    const shown = textOf(await client.request("structure.show", { sessionKey: KEY }));
    expect(shown).toContain("1. 보관: docs/old.md");

    const applied = textOf(await client.request("structure.apply", { sessionKey: KEY, numbers: [1] }));
    expect(applied).toContain("archive/");
    const archived = snapshotTree(home).filter((entry) => entry.path.startsWith("archive/") && entry.kind === "file");
    expect(archived.map((entry) => entry.path)).toEqual([expect.stringMatching(/^archive\/\d{4}-\d{2}-\d{2}\/docs\/old\.md$/)]);
    expect(fs.existsSync(path.join(home, "docs", "old.md"))).toBe(false);
    expect(contentMultiset(home)).toEqual(multiset);

    const undone = textOf(await client.request("structure.undo", { sessionKey: KEY }));
    expect(undone).toContain("1. 보관: docs/old.md");
    expect(snapshotTree(home).map((entry) => `${entry.kind}:${entry.path}:${entry.hash}`)).toEqual(
      before.map((entry) => `${entry.kind}:${entry.path}:${entry.hash}`),
    );
  });

  it("WM-04 cron.enabled 가 꺼져도 구조 점검이 돈다 — 큐는 사용자 예약과 따로다", async () => {
    let home = "";
    let before: ReturnType<typeof snapshotTree> = [];
    const app = await launch({ ANTHROPIC_API_KEY: "sk-ant-fake" }, () => {
      const configPath = getDefaultConfigPath();
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ cron: { enabled: false } }));
      home = seedProject();
      before = snapshotTree(home);
    });
    await vi.waitFor(() => expect(logsOf(app, "project.structure_review.proposed")).toHaveLength(1), WAIT);
    expect(logsOf(app, "cron.scheduler.started")).toEqual([]);
    expect(logsOf(app, "system_jobs.started")).toEqual([
      expect.objectContaining({ jobs: ["distill", "structure-review", "daily-summary", "state-retention"] }),
    ]);
    expect(snapshotTree(home)).toEqual(before);
  });

  it("Q5 / T-235 알림 종류는 cronResult·securityAlert·notice 셋이다 — 구조 제안은 notice", () => {
    const kinds = (MissedNotificationSchema.properties.kind.anyOf as Array<{ const: string }>).map((schema) => schema.const);
    expect(kinds).toEqual(["cronResult", "securityAlert", "notice"]);
  });

  it("Q6·N5 모델이 없는 Gateway 에서도 structure.* 넷이 응답하고, 기다리던 제안을 적용·되돌릴 수 있다", async () => {
    let home = "";
    const app = await launch({}, () => {
      home = seedProject();
      const dataDir = process.env["SPONGE_DATA_DIR"]!;
      const survey = surveyHome(home, { maxEntries: 5000, shallowTopLevel: SHALLOW });
      const structure = fs.readFileSync(path.join(home, "STRUCTURE.md"), "utf-8");
      const { ops } = validateStructurePlan(
        [{ kind: "archive", path: "docs/old.md", reason: "오래됨" }],
        survey,
        deriveReviewFacts(survey, { structure }, Date.now()),
        structure,
      );
      new StructureReviewStore({ layoutOf: (id) => dataLayout(dataDir).projectStructureReview(id) }).writeProposal("alpha", {
        version: 1,
        createdAt: new Date().toISOString(),
        ops,
      });
    });
    expect(logsOf(app, "project.structure_review.unavailable")).toEqual([expect.objectContaining({ reason: "no_provider" })]);
    expect(requests).toEqual([]);

    const client = await connect(app);
    expect((await client.request("session.init", { sessionKey: KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const advertised = ((client.hello["payload"] as Frame)["features"] as { methods: string[] }).methods;
    for (const method of ["structure.show", "structure.apply", "structure.reject", "structure.undo"]) expect(advertised).toContain(method);

    expect(textOf(await client.request("structure.show", { sessionKey: KEY }))).toContain("1. 보관: docs/old.md");
    expect(textOf(await client.request("structure.apply", { sessionKey: KEY }))).toContain("archive/");
    expect(fs.existsSync(path.join(home, "docs", "old.md"))).toBe(false);
    expect(textOf(await client.request("structure.undo", { sessionKey: KEY }))).toContain("1. 보관: docs/old.md");
    expect(fs.readFileSync(path.join(home, "docs", "old.md"), "utf-8")).toBe("OLD-CONTENT");
    expect(textOf(await client.request("structure.reject", { sessionKey: KEY }))).toContain("없습니다");
  });

  it("명령 통합 R-5 attach 직후·프로젝트 전환 직후의 CLI 세션은 structure.* 를 쓰고, 붙은 적 없는 키·채널 키는 거부된다", async () => {
    const app = await launch({}, () => {
      seedProject();
      const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
      expect(store.createProject({ name: "beta", tone: "concise and natural." }).ok).toBe(true);
    });
    const client = await connect(app);
    const codeOf = (response: Frame): unknown => ((response["error"] as Frame | undefined) ?? {})["code"];

    // attach 직후(첫 run 전) — 서버가 ws 를 기록했다.
    expect((await client.request("session.init", { sessionKey: KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const shown = await client.request("structure.show", { sessionKey: KEY });
    expect(shown["ok"]).toBe(true);

    // CLI 가 /project use 뒤에 보내는 순서 그대로: project.use → 받은 키로 session.init → structure.*
    const used = await client.request("project.use", { name: "beta" });
    const nextKey = String((used["payload"] as Frame)["sessionKey"]);
    expect((await client.request("session.init", { sessionKey: nextKey, cwd: "/tmp" }))["ok"]).toBe(true);
    expect((await client.request("structure.show", { sessionKey: nextKey }))["ok"]).toBe(true);

    // 붙은 적 없는 키 — 기록이 없어 거부(fail-closed).
    const unseen = storeSessionKey({ projectId: "beta", rest: "cli:other" });
    expect(codeOf(await client.request("structure.show", { sessionKey: unseen }))).toBe("FORBIDDEN");
    // Telegram 대화의 키 — attach 가 거부되므로 이 연결의 기록이 생기지 않는다.
    const telegramKey = storeSessionKey({ projectId: "alpha", rest: "tg:42" });
    await client.request("session.init", { sessionKey: telegramKey, cwd: "/tmp" });
    expect(codeOf(await client.request("structure.apply", { sessionKey: telegramKey }))).toBe("FORBIDDEN");
  });

  it("WM-04 T-1424 SN-E1 1판 프로젝트의 사용자 STRUCTURE.md 폴더 — 모델 없이 옮기기 제안 → 적용으로 이름이 풀리고 되돌리면 다시 잡힌다", async () => {
    let home = "";
    let before: ReturnType<typeof snapshotTree> = [];
    const app = await launch({ ANTHROPIC_API_KEY: "sk-ant-fake" }, () => {
      const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
      expect(store.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
      expect(store.updateManifest("alpha", (manifest) => ({ ...manifest, templateVersion: 1 })).ok).toBe(true);
      home = store.projectDir("alpha");
      // Version 1 had no STRUCTURE.md: the user's own folder sits under that name.
      fs.rmSync(path.join(home, "STRUCTURE.md"));
      fs.mkdirSync(path.join(home, "STRUCTURE.md", "drafts"), { recursive: true });
      fs.writeFileSync(path.join(home, "STRUCTURE.md", "plan.md"), "USER-PLAN");
      fs.writeFileSync(path.join(home, "STRUCTURE.md", "drafts", "d.md"), "USER-DRAFT");
      before = snapshotTree(home);
    });
    await vi.waitFor(() => expect(logsOf(app, "project.structure_review.proposed")).toHaveLength(1), WAIT);
    expect(requests).toHaveLength(0);
    expect(snapshotTree(home)).toEqual(before);
    const manifestOf = () => {
      const loaded = new ProjectStore({ dataDir: app.dataDir }).loadManifest("alpha");
      return loaded.ok ? loaded.value : undefined;
    };
    expect(manifestOf()?.skeletonNames).toEqual({ through: 4, held: ["STRUCTURE.md"] });

    const client = await connect(app);
    await client.request("session.init", { sessionKey: KEY, cwd: "/tmp" });
    const multiset = contentMultiset(home);
    expect(textOf(await client.request("structure.show", { sessionKey: KEY }))).toContain("1. 이동: STRUCTURE.md → STRUCTURE.md-1");
    const applied = textOf(await client.request("structure.apply", { sessionKey: KEY }));
    expect(applied).not.toContain("건너뜀");
    expect(fs.readFileSync(path.join(home, "STRUCTURE.md-1", "drafts", "d.md"), "utf-8")).toBe("USER-DRAFT");
    expect(fs.existsSync(path.join(home, "STRUCTURE.md"))).toBe(false);
    expect(contentMultiset(home)).toEqual(multiset);
    expect(manifestOf()?.skeletonNames?.held).toEqual([]);

    await client.request("structure.undo", { sessionKey: KEY });
    expect(snapshotTree(home)).toEqual(before);
    expect(manifestOf()?.skeletonNames?.held).toEqual(["STRUCTURE.md"]);
    expect(requests).toHaveLength(0);
  });
});
