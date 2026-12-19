import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createSpongeApp } from "../helpers/create-app.js";
import { connectClient, failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";
import {
  GROUP_KEY,
  OWNER_KEY,
  approvalRequests,
  locationsIn,
  logsOf,
  systemOf,
  toolResultOf,
  useScriptedGateway,
  type ScriptedClient,
} from "../helpers/scripted-gateway.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { OwnerCommandService } from "../../src/app/commands/owner-command-service.js";
import type { AttemptExecutor } from "../../src/contracts/execution.js";
import { DEFAULT_PROTOCOL_VERSION } from "../../src/contracts/gateway/frames.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { APPROVAL_DENY_REASON } from "../../src/contracts/security/approval.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { defaultTone } from "../../src/core/projects/project-seed-text.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { startGateway } from "../../src/entrypoints/gateway/start.js";
import { RecordingLogSink } from "../helpers/log-sink.js";
import { storeRemoval } from "../helpers/project-removal.js";

// Phase 1 이월 Goal 6-①: 프로젝트 생성 → run → 전환 → 독립 transcript
let dataDir: string;
let store: ProjectStore;

const echoExecutor: AttemptExecutor = async ({ turn }) => ({
  assistantText: `echo:${turn}`,
});

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-e2e-proj-"));
  store = new ProjectStore({ dataDir });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe("project lifecycle e2e", () => {
  it("project.new → run → project.use 전환 → 프로젝트별 독립 transcript", async () => {
    const onProjectCreated = vi.fn();
    const app = createSpongeApp({
      attemptExecutor: echoExecutor,
      gatewayOptions: { ownerCommands: new OwnerCommandService({ locale: "ko", projects: store, removeProject: storeRemoval(store), onProjectCreated }) },
    });

    // 1) 두 프로젝트 생성 (onProjectCreated 콜백 발화 확인 — 유지보수 잡 등록 훅)
    const s = (await app.client.request("project.new", { name: "stocks" })) as Record<string, unknown>;
    const d = (await app.client.request("project.new", { name: "dev" })) as Record<string, unknown>;
    expect(s["sessionKey"]).toBe("project:stocks:cli:main");
    expect(d["sessionKey"]).toBe("project:dev:cli:main");
    expect(onProjectCreated).toHaveBeenCalledWith("stocks");
    expect(onProjectCreated).toHaveBeenCalledWith("dev");

    // 2) stocks 세션에서 run
    await app.client.request(
      "agent",
      { message: "stocks-msg", sessionKey: "project:stocks:cli:main" },
      { expectFinal: true },
    );
    // 3) dev 세션에서 run
    await app.client.request(
      "agent",
      { message: "dev-msg", sessionKey: "project:dev:cli:main" },
      { expectFinal: true },
    );

    // 4) 프로젝트별 transcript 독립 확인
    const stocksHistory = (await app.client.request("chat.history", {
      sessionKey: "project:stocks:cli:main",
    })) as Record<string, unknown>;
    const devHistory = (await app.client.request("chat.history", {
      sessionKey: "project:dev:cli:main",
    })) as Record<string, unknown>;

    const stocksMsgs = JSON.stringify(stocksHistory["messages"]);
    const devMsgs = JSON.stringify(devHistory["messages"]);
    expect(stocksMsgs).toContain("stocks-msg");
    expect(stocksMsgs).not.toContain("dev-msg");
    expect(devMsgs).toContain("dev-msg");
    expect(devMsgs).not.toContain("stocks-msg");

    // 5) project.use 전환 → 바인딩 갱신
    const used = (await app.client.request("project.use", { name: "stocks" })) as Record<string, unknown>;
    expect(used["sessionKey"]).toBe("project:stocks:cli:main");
    expect(store.resolveBinding("cli:default")).toBe("stocks");
  });

  it("레지스트리 0개 상태에서 project.list는 빈 목록", async () => {
    const app = createSpongeApp({
      attemptExecutor: echoExecutor,
      gatewayOptions: { ownerCommands: new OwnerCommandService({ locale: "ko", projects: store, removeProject: storeRemoval(store) }) },
    });
    const list = (await app.client.request("project.list", {})) as Record<string, unknown>;
    expect(list["projects"]).toEqual([]);
    expect(list["current"]).toBeNull();
  });
});

/**
 * 프로젝트 삭제 — **실제 조립**(`entrypoints/gateway/start.ts`)으로 띄운 Gateway에서 본다.
 *
 * 핸들러에 삭제 함수(`removeProject`)를 묶는 것은 조립이다. 조립에서 빠지면 삭제는 폴더만 옮기고, 그 프로세스가
 * 세션 키로 들고 있던 것(대화·승인·예약)이 같은 이름의 새 프로젝트로 넘어간다 — 단위 테스트는 전부 초록인 채로.
 * 아래 E-1·E-2·E-3 의 기대값은 저장소만 부르는 조립에서는 나올 수 없다.
 */
const scripted = useScriptedGateway();
const NEWS_KEY = storeSessionKey({ projectId: "news", rest: CLI_MAIN_SESSION_REST });
const OLD_MARKER = "OLD-CONVERSATION-MARKER-7f3a";

const payloadOf = (frame: Frame): Frame => (frame["payload"] as Frame | undefined) ?? {};
const confirmFrames = (client: ScriptedClient): Frame[] =>
  client.frames.filter((frame) => frame["method"] === PERMISSION_CHALLENGE_METHOD);

async function waitFor<T>(what: string, probe: () => T | undefined): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** run 하나를 메시지와 함께 넣고 완료까지 기다린다 — 완료하지 못하면 도우미의 `run` 이 진단과 함께 던진다. */
async function say(client: ScriptedClient, sessionKey: string, message: string): Promise<void> {
  await scripted.run(client, sessionKey, [], { message });
}

/**
 * 집 밖 경로에 쓰게 해서 승인 창을 띄운다. 창이 뜬 시점의 프레임과, 답한 뒤 run 이 끝나기를 기다리는 함수를 돌려준다.
 * 창이 떠 있는 동안 그 run 은 끝나지 않은 상태다.
 */
async function writeOutside(
  client: ScriptedClient,
  sessionKey: string,
  target: string,
): Promise<{ challenge: Frame; answer: (payload: Frame) => Promise<void> }> {
  const seen = confirmFrames(client).length;
  const pending = scripted.run(client, sessionKey, [{ name: "write_file", input: { path: target, content: "x" } }]);
  const challenge = await waitFor("승인 창", () => confirmFrames(client)[seen]);
  return {
    challenge,
    answer: async (payload) => {
      client.respond(String(challenge["id"]), payload);
      await pending;
    },
  };
}

/**
 * 예약을 건다. 등록 전에 사전 점검 선택 창이 뜨므로(T-079) 거부 — "점검하고 등록" — 로 답해 run 을 끝낸다.
 */
async function scheduleBriefing(client: ScriptedClient, sessionKey: string): Promise<void> {
  const seen = confirmFrames(client).length;
  const pending = scripted.run(client, sessionKey, [
    { name: "cron_create", input: { when: "0 9 * * *", prompt: "브리핑" } },
  ]);
  const challenge = await waitFor("점검 선택 창", () => confirmFrames(client)[seen]);
  client.respond(String(challenge["id"]), { allowed: false });
  await pending;
}

async function launchWithNews(): Promise<{ app: Booted; client: ScriptedClient; outside: string }> {
  const { app, client } = await scripted.launch();
  const outsideDir = makeTempDir("sponge-e2e-outside-");
  scripted.cleanups.push(() => cleanupDir(outsideDir));
  expect(failureOf(await client.request("project.new", { name: "news" }))).toBeUndefined();
  expect((await client.request("session.init", { sessionKey: NEWS_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  return { app, client, outside: path.join(outsideDir, "out.txt") };
}

describe("project.delete e2e — 실제 조립", () => {
  it("E-1 PM-10 지운 프로젝트와 같은 이름의 새 프로젝트는 옛 대화·승인·예약을 만나지 않는다 (G2 · R-10 · R-12)", async () => {
    const { app, client, outside } = await launchWithNews();
    const layout = dataLayout(app.dataDir);

    // 옛 news: 대화 한 턴, 집 밖 쓰기를 "이 세션"으로 승인, 예약 1건
    await say(client, NEWS_KEY, OLD_MARKER);
    const first = await writeOutside(client, NEWS_KEY, outside);
    await first.answer({ allowed: true, scope: "session" });
    expect(readFileSync(outside, "utf-8")).toBe("x");
    const confirmsBefore = confirmFrames(client).length;
    await scripted.run(client, NEWS_KEY, [{ name: "write_file", input: { path: outside, content: "y" } }]);
    expect(confirmFrames(client).length, "세션 승인이 살아 있는 동안은 다시 묻지 않는다").toBe(confirmsBefore);
    await scheduleBriefing(client, NEWS_KEY);
    const registered = logsOf(app, "cron.job.registered").map((entry) => String(entry["jobId"]));
    const userJobId = registered.find((id) => id.startsWith("cron:"));
    expect(userJobId, "예약이 등록됐다").toBeDefined();
    expect(logsOf(app, "system_jobs.project_added").map((entry) => entry["projectId"])).toContain("news");

    // 다른 프로젝트로 전환한 뒤 삭제
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    const deleted = await client.request("project.delete", { name: "news", confirmed: true });
    expect(failureOf(deleted)).toBeUndefined();
    const archivedTo = String(payloadOf(deleted)["archivedTo"]);
    expect(archivedTo.startsWith(path.join(layout.archiveDir, "news-"))).toBe(true);
    expect(existsSync(path.join(archivedTo, "home", "PROJECT.md"))).toBe(true);
    const archivedTranscripts = readdirSync(path.join(archivedTo, "state", "sessions")).map((name) =>
      readFileSync(path.join(archivedTo, "state", "sessions", name), "utf-8"),
    );
    expect(archivedTranscripts.some((text) => text.includes(OLD_MARKER)), "옛 대화 기록은 보관본에 있다").toBe(true);
    expect(readFileSync(path.join(archivedTo, "state", "cron.json"), "utf-8")).toContain(userJobId!);
    expect(existsSync(layout.projectHome("news"))).toBe(false);
    expect(existsSync(layout.projectState("news").dir)).toBe(false);
    // 두 큐에서 다 내린다 — 사용자 예약은 크론에서, 증류·구조 점검은 시스템 작업 큐에서 (T-172 D13).
    expect(logsOf(app, "cron.project.jobs_dropped").at(-1)).toMatchObject({ projectId: "news", count: 1 });
    expect(logsOf(app, "system_jobs.project_dropped").at(-1)).toMatchObject({ projectId: "news" });

    // 같은 이름으로 다시 만든다 — 같은 프로세스, 같은 세션 키
    expect(failureOf(await client.request("project.new", { name: "news" }))).toBeUndefined();
    expect((await client.request("session.init", { sessionKey: NEWS_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const sessions = payloadOf(await client.request("sessions.list", { projectId: "news" }))["sessions"] as unknown[];
    expect(sessions.filter((session) => ((session as Frame)["usage"] as Frame)["totalRuns"] !== 0)).toEqual([]);

    const requests = await scripted.run(client, NEWS_KEY, [{ name: "cron_list", input: {} }]);
    expect(JSON.stringify(requests[0]?.messages), "새 턴의 모델 요청에 옛 대화가 없다").not.toContain(OLD_MARKER);
    expect(JSON.stringify(requests), "보관 경로가 모델에게 가지 않는다").not.toContain("state/archive");
    expect(toolResultOf(requests), "예약 목록에 옛 잡이 없다").not.toContain(userJobId!);

    // 옛 세션에서 받은 "이 세션" 승인은 넘어오지 않는다 — 같은 경로에 다시 묻는다
    const again = await writeOutside(client, NEWS_KEY, outside);
    expect(payloadOf(again.challenge)).toBeDefined();
    await again.answer({ allowed: false });
    expect(readFileSync(outside, "utf-8")).toBe("y");
  });

  it("PM-27 프로젝트 삭제 뒤 보관 폴더에 브라우저 프로필이 없다 (실제 조립, T-1471 R-15)", async () => {
    const { app, client } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    const profileDir = layout.projectState("news").browserProfileDir;
    mkdirSync(path.join(profileDir, "Default"), { recursive: true });
    writeFileSync(path.join(profileDir, "Default", "Cookies"), "login-state");
    // Chrome 이 다시 켤 때 쓰는 복원용 상태 (T-1981)
    mkdirSync(path.join(profileDir, "Default", "Sessions"));
    for (const file of ["Session_1", "Tabs_1"]) writeFileSync(path.join(profileDir, "Default", "Sessions", file), "restore-state");
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();

    const deleted = await client.request("project.delete", { name: "news", confirmed: true });

    expect(failureOf(deleted)).toBeUndefined();
    const archivedTo = String(payloadOf(deleted)["archivedTo"]);
    expect(existsSync(path.join(archivedTo, "state"))).toBe(true);
    expect(existsSync(path.join(archivedTo, "state", "browser", "profile"))).toBe(false);
    const archived = readdirSync(archivedTo, { recursive: true, withFileTypes: true });
    expect(archived.filter((entry) => entry.isDirectory() && entry.name === "Sessions")).toEqual([]);
    const files = archived.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    expect(files.length, "보관 폴더를 실제로 훑었다").toBeGreaterThan(0);
    expect(files.filter((file) => /login-state|restore-state/.test(readFileSync(file, "utf-8")))).toEqual([]);
    expect(existsSync(profileDir)).toBe(false);
  });

  it("E-2 삭제한 뒤 같은 데이터 폴더로 Gateway 를 다시 띄워도 그 프로젝트의 예약과 세션은 올라오지 않는다 (G4)", async () => {
    const { app, client } = await launchWithNews();
    await say(client, NEWS_KEY, OLD_MARKER);
    await scheduleBriefing(client, NEWS_KEY);
    const userJobId = logsOf(app, "cron.job.registered")
      .map((entry) => String(entry["jobId"]))
      .find((id) => id.startsWith("cron:"));
    expect(userJobId).toBeDefined();
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    expect(failureOf(await client.request("project.delete", { name: "news", confirmed: true }))).toBeUndefined();

    // 재시작 — 환경(데이터 폴더·포트)은 이 테스트 동안 그대로다
    client.close();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    const secondLogs = new RecordingLogSink();
    const second = await startGateway({ exit: () => undefined, stderr: () => undefined, logSink: secondLogs });
    scripted.cleanups.push(async () => {
      await second.shutdown({ reason: "signal", signal: "SIGTERM" });
      await second.dispose();
    });
    const client2 = await connectClient(app.port);
    scripted.cleanups.push(() => client2.close());

    const events = secondLogs.entries();
    const registered = events.filter((entry) => entry.event === "cron.job.registered").map((entry) => String(entry["jobId"]));
    expect(registered).not.toContain(userJobId!);
    // 시스템 작업 큐는 남은 프로젝트(alpha)만 읽는다 — 지운 news 의 상태 폴더를 기록하러 되살리지 않는다.
    expect(events.find((entry) => entry.event === "system_jobs.started")).toMatchObject({ projects: 1 });
    expect(existsSync(dataLayout(app.dataDir).projectState("news").dir)).toBe(false);
    const sessions = payloadOf(await client2.request("sessions.list", {}))["sessions"] as Frame[];
    expect(sessions.map((session) => String(session["key"])).filter((key) => key.startsWith("project:news:"))).toEqual([]);
    expect(payloadOf(await client2.request("project.list", {}))["projects"]).toEqual(["alpha"]);
  });

  it("E-3 그 프로젝트에서 run 이 끝나지 않은 동안에는 삭제가 거부되고, 끝난 뒤에는 된다 (D7 · R-9 · R-12)", async () => {
    const { app, client, outside } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();

    // 승인 창이 떠 있는 동안 그 run 은 끝나지 않는다
    const held = await writeOutside(client, NEWS_KEY, outside);
    const refused = await client.request("project.delete", { name: "news", confirmed: true });
    expect(JSON.stringify(failureOf(refused))).toContain("project is busy");
    expect(existsSync(layout.archiveDir)).toBe(false);
    expect(existsSync(layout.projectHome("news"))).toBe(true);
    expect(logsOf(app, "gateway.project.delete_refused")).toHaveLength(1);

    await held.answer({ allowed: false });
    const deleted = await client.request("project.delete", { name: "news", confirmed: true });
    expect(failureOf(deleted)).toBeUndefined();
    expect(existsSync(String(payloadOf(deleted)["archivedTo"]))).toBe(true);
  });

  it("C13 T-349 project.list 의 archiveDir 은 이 Gateway 데이터 폴더의 보관 폴더이고, 삭제의 archivedTo 가 그 아래다", async () => {
    const { app, client } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    const archiveDir = payloadOf(await client.request("project.list", {}))["archiveDir"];
    expect(archiveDir).toBe(path.join(app.dataDir, "state", "archive"));
    expect(archiveDir).toBe(layout.archiveDir);
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    const deleted = await client.request("project.delete", { name: "news", confirmed: true });
    expect(failureOf(deleted)).toBeUndefined();
    expect(String(payloadOf(deleted)["archivedTo"]).startsWith(`${String(archiveDir)}${path.sep}`)).toBe(true);
  });

  it("E-4 PM-06 삭제된 프로젝트의 보관본을 다른 프로젝트의 에이전트가 읽지 못한다", async () => {
    const { app, client } = await launchWithNews();
    await say(client, NEWS_KEY, OLD_MARKER);
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    const deleted = await client.request("project.delete", { name: "news", confirmed: true });
    const sessionsDir = path.join(String(payloadOf(deleted)["archivedTo"]), "state", "sessions");
    const transcript = path.join(sessionsDir, readdirSync(sessionsDir)[0]!);
    expect(readFileSync(transcript, "utf-8")).toContain(OLD_MARKER);

    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const requests = await scripted.run(client, OWNER_KEY, [{ name: "read_file", input: { path: transcript } }]);

    expect(toolResultOf(requests)).toContain(APPROVAL_DENY_REASON.hard);
    expect(JSON.stringify(requests)).not.toContain(OLD_MARKER);
    expect(logsOf(app, "path_boundary.denied").length).toBeGreaterThan(0);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("T-2058 A-3 확인 표시가 없는 요청은 지울 수 있는 프로젝트도 지우지 않고, 표시가 있으면 지운다", async () => {
    const { app, client } = await launchWithNews();
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    const home = dataLayout(app.dataDir).projectHome("news");

    const refused = await client.request("project.delete", { name: "news" });
    expect(JSON.stringify(failureOf(refused))).toContain("project deletion was not confirmed: news");
    expect(existsSync(home)).toBe(true);
    expect(payloadOf(await client.request("project.list", {}))["projects"]).toEqual(["alpha", "news"]);

    expect(failureOf(await client.request("project.delete", { name: "news", confirmed: true }))).toBeUndefined();
    expect(existsSync(home)).toBe(false);
  });

  it("T-2058 A-4 앞 번호의 옛 창은 connect 에서 거절돼 삭제 요청을 보낼 수 없다", async () => {
    const { app } = await launchWithNews();
    const ws = new WebSocket(`ws://127.0.0.1:${String(app.port)}`);
    const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
    const answer = new Promise<Frame>((resolve) => {
      ws.on("message", (data) => {
        const frame = JSON.parse(String(data)) as Frame;
        if (frame["event"] === "connect.challenge") {
          const old = DEFAULT_PROTOCOL_VERSION - 1;
          const client = { id: "old-window", version: "0.0.0", platform: "test", mode: "test" };
          ws.send(JSON.stringify({ type: "req", id: "c", method: "connect", params: { minProtocol: old, maxProtocol: old, client, role: "operator", caps: [] } }));
        }
        if (frame["type"] === "res") resolve(frame);
      });
    });
    expect(failureOf(await answer)).toMatchObject({ message: "protocol mismatch", details: { expectedProtocol: DEFAULT_PROTOCOL_VERSION } });
    expect(await closed).toBe(1002);
  });

  it("E-5 요청한 채널이 묶인 프로젝트는 삭제가 거부되고 아무것도 바뀌지 않는다 (D8)", async () => {
    const { app, client } = await launchWithNews();
    const layout = dataLayout(app.dataDir);

    const refused = await client.request("project.delete", { name: "news" });

    expect(JSON.stringify(failureOf(refused))).toContain("cannot delete the project this channel is using");
    expect(existsSync(layout.projectHome("news"))).toBe(true);
    expect(existsSync(layout.archiveDir)).toBe(false);
    expect(payloadOf(await client.request("project.list", {}))["projects"]).toEqual(["alpha", "news"]);
  });

  it("E-6 T-423 C12·C13 지운 프로젝트의 세션 키로 보낸 chat.send·agent 는 run 없이 거부되고 상태 폴더를 다시 만들지 않는다", async () => {
    const { app, client } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    await say(client, NEWS_KEY, OLD_MARKER);
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    const deleted = await client.request("project.delete", { name: "news", confirmed: true });
    expect(failureOf(deleted)).toBeUndefined();
    const archivedTo = String(payloadOf(deleted)["archivedTo"]);
    const archivedBefore = readdirSync(path.join(archivedTo, "state", "sessions")).sort();

    // C12: both run entries answer with the refusal instead of a run.
    for (const method of ["chat.send", "agent"]) {
      const answer = payloadOf(await client.request(method, { sessionKey: NEWS_KEY, message: "after delete" }));
      expect(answer, method).toMatchObject({ ok: false, reason: "project-deleted", projectId: "news" });
      expect(String(answer["text"]), method).toContain("/project use");
      expect(answer["runId"], method).toBeUndefined();
    }
    expect(logsOf(app, "gateway.run.project_deleted")).toHaveLength(2);

    // C13: nothing recreated the deleted project's folders, and the archive is untouched.
    expect(existsSync(layout.projectState("news").dir)).toBe(false);
    expect(existsSync(layout.projectHome("news"))).toBe(false);
    expect(readdirSync(path.join(archivedTo, "state", "sessions")).sort()).toEqual(archivedBefore);
    expect(payloadOf(await client.request("project.list", {}))["projects"]).toEqual(["alpha"]);
  });
});

/**
 * T-422 — `sponge chat` 창마다 고유 키. **실제 조립**에서 WS 연결 둘을 창 A·B 로 붙인다. 창의 프로젝트와 삭제 보호는
 * 조립이 서비스에 넘기는 연결 보기(`cliWindows`)에서 나오므로, 그 배선이 빠지면 C18 의 삭제가 성공해 실패한다.
 */
describe("CLI 창마다 프로젝트 e2e — 실제 조립 (T-422)", () => {
  const WIN_A = "cli:w-a";
  const WIN_B = "cli:w-b";
  const ALPHA_KEY = storeSessionKey({ projectId: "alpha", rest: CLI_MAIN_SESSION_REST });

  /** 창 A 는 news, 창 B 는 alpha 에 붙는다. */
  async function twoWindows() {
    const { app, client: a } = await launchWithNews();
    expect((await a.request("session.init", { sessionKey: NEWS_KEY, cwd: "/tmp", channelKey: WIN_A }))["ok"]).toBe(true);
    const b = await connectClient(app.port);
    scripted.cleanups.push(() => b.close());
    expect((await b.request("session.init", { sessionKey: ALPHA_KEY, cwd: "/tmp", channelKey: WIN_B }))["ok"]).toBe(true);
    return { app, a, b };
  }

  /** 연결 종료는 서버에 비동기로 닿는다 — 삭제가 될 때까지 짧게 다시 묻는다. */
  async function retryUntilDeleted(client: Awaited<ReturnType<typeof connectClient>>): Promise<Frame> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const response = await client.request("project.delete", { name: "news", confirmed: true, channelKey: WIN_B });
      if (failureOf(response) === undefined) return response;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("창을 닫은 뒤에도 삭제가 거부된다");
  }

  it("C18 다른 창이 연 프로젝트는 지울 수 없고 폴더·등록이 그대로다", async () => {
    const { app, b } = await twoWindows();
    const refused = await b.request("project.delete", { name: "news", channelKey: WIN_B });
    expect(JSON.stringify(failureOf(refused))).toContain("cannot delete a project another CLI window has open: news");
    expect(existsSync(dataLayout(app.dataDir).projectHome("news"))).toBe(true);
    expect(payloadOf(await b.request("project.list", { channelKey: WIN_B }))["projects"]).toEqual(["alpha", "news"]);
  });

  it("C19 ● 가 창마다 다르다", async () => {
    const { a, b } = await twoWindows();
    expect(payloadOf(await a.request("project.list", { channelKey: WIN_A }))["current"]).toBe("news");
    expect(payloadOf(await b.request("project.list", { channelKey: WIN_B }))["current"]).toBe("alpha");
  });

  it("C20 창이 닫히면 그 프로젝트를 지울 수 있다", async () => {
    const { a, b } = await twoWindows();
    a.close();
    expect(failureOf(await retryUntilDeleted(b))).toBeUndefined();
  });

  it("C21 키 없는 project.new(`sponge project new`)는 열린 창을 바꾸지 않고, 새 창만 새 프로젝트로 연다", async () => {
    const { app, a, b } = await twoWindows();
    expect(failureOf(await b.request("project.new", { name: "gamma" }))).toBeUndefined();
    expect(payloadOf(await a.request("project.list", { channelKey: WIN_A }))["current"]).toBe("news");
    const refused = await b.request("project.delete", { name: "news", channelKey: WIN_B });
    expect(JSON.stringify(failureOf(refused))).toContain("cannot delete a project another CLI window has open");
    const fresh = await connectClient(app.port);
    scripted.cleanups.push(() => fresh.close());
    const opened = await fresh.request("session.init", { cwd: "/tmp", channelKey: "cli:w-c" });
    expect(payloadOf(opened)["sessionKey"]).toBe("project:gamma:cli:main");
  });
});

/**
 * 공용 구역(명세 PM-18·PM-19) — **실제 조립**에서 한 프로젝트가 내놓은 자료를 다른 프로젝트가 읽는다.
 * 프로젝트는 `alpha`(읽는 쪽, 도우미가 만든다)와 `news`(내놓는 쪽). 모델은 대역이고 도구·정책·저장소는 실물이다.
 * 케이스 번호는 run `20261013_agent-harness-5-shared-zone`의 합격선이다.
 */
describe("공용 구역 e2e — 실제 조립 (PM-18·PM-19)", () => {
  const SHARED_MARKER = "SHARED-BY-NEWS-91c2";

  it("PM-19 C-58 기동하면 공용 구역 폴더가 있고, 프로젝트의 공유 폴더는 만들어지지 않는다 (R-14)", async () => {
    const { app } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    expect(existsSync(layout.sharedDir)).toBe(true);
    // 프로젝트의 공유 폴더는 없다. 구역 바로 아래에 있는 것은 사용자 스킬 폴더와, 기동이 한 번 만드는 사용자 프로필
    // 파일뿐이다 (USER.md — 명세 PM-20, 2026-10-13).
    expect(readdirSync(layout.sharedDir).filter((name) => name !== "skills")).toEqual(["USER.md"]);
  });

  it("PM-18 PM-19 C-59 내놓기 → 다른 프로젝트가 읽기 → 다른 프로젝트는 쓰지 못함 → 삭제하면 보관으로 → 같은 이름의 새 프로젝트는 물려받지 않는다", async () => {
    const { app, client } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    const sharedFile = path.join(layout.projectShared("news"), "summary", "a.md");

    // news가 자기 공유 폴더에 쓴다 — 폴더가 아직 없고, 승인 창은 뜨지 않는다.
    expect(existsSync(layout.projectShared("news"))).toBe(false);
    const wrote = await scripted.run(client, NEWS_KEY, [{ name: "write_file", input: { path: sharedFile, content: SHARED_MARKER } }]);
    expect(readFileSync(sharedFile, "utf-8")).toBe(SHARED_MARKER);
    // news의 지시문은 자기 공유 폴더를 말한다. 목록에는 자기 프로젝트가 없다.
    expect(systemOf(wrote[0])).toContain("## Shared zone");
    expect(systemOf(wrote[0])).toContain(layout.projectShared("news"));
    expect(systemOf(wrote[0])).not.toContain("<shared_projects>");

    // alpha가 읽는다 — 승인 창 없이. 지시문의 목록에 news가 위치와 함께 나타났다.
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    const read = await scripted.run(client, OWNER_KEY, [{ name: "read_file", input: { path: sharedFile } }]);
    expect(toolResultOf(read)).toContain(SHARED_MARKER);
    expect(locationsIn(systemOf(read[0]), "shared_projects")).toEqual([layout.projectShared("news")]);
    // 내용은 주입되지 않는다 — 도구로 읽기 전의 요청에는 없다.
    expect(JSON.stringify(read[0])).not.toContain(SHARED_MARKER);

    // alpha는 news의 공유 폴더에도, news의 집에도 쓰지 못한다 — 묻지 않고 거부.
    const refused = await scripted.run(client, OWNER_KEY, [
      { name: "write_file", input: { path: path.join(layout.projectShared("news"), "x.md"), content: "x" } },
    ]);
    // 사유는 공용 구역 전용 문구다(T-096) — 일반 봉인 문구가 아니다.
    expect(toolResultOf(refused)).toContain(APPROVAL_DENY_REASON.sharedOtherWrite);
    expect(existsSync(path.join(layout.projectShared("news"), "x.md"))).toBe(false);
    const home = await scripted.run(client, OWNER_KEY, [
      { name: "read_file", input: { path: path.join(layout.projectHome("news"), "PROJECT.md") } },
    ]);
    expect(toolResultOf(home)).toContain(APPROVAL_DENY_REASON.hard);
    expect(approvalRequests(app, client)).toEqual([]);

    // news를 지우면 공유 폴더도 보관으로 간다. alpha의 다음 조립에서 목록이 빠진다.
    expect(failureOf(await client.request("project.use", { name: "alpha" }))).toBeUndefined();
    const deleted = await client.request("project.delete", { name: "news", confirmed: true });
    expect(failureOf(deleted)).toBeUndefined();
    const archivedTo = String(payloadOf(deleted)["archivedTo"]);
    expect(readFileSync(path.join(archivedTo, "shared", "summary", "a.md"), "utf-8")).toBe(SHARED_MARKER);
    expect(existsSync(layout.projectShared("news"))).toBe(false);
    const after = await scripted.run(client, OWNER_KEY, [{ name: "read_file", input: { path: sharedFile } }]);
    expect(systemOf(after[0])).not.toContain("<shared_projects>");
    // 앞 턴에서 읽은 내용은 alpha의 대화 기록에 남아 있다 — 이번 읽기의 결과에만 없다.
    expect(toolResultOf(after)).not.toContain(SHARED_MARKER);

    // 같은 이름으로 다시 만든다 — 새 프로젝트에는 공유 폴더가 없다.
    expect(failureOf(await client.request("project.new", { name: "news" }))).toBeUndefined();
    expect(existsSync(layout.projectShared("news"))).toBe(false);
  });

  it("PM-18 PM-10 C-65 제3자 입력 세션 — 지시문에 공용 구역이 없고, 다른 프로젝트의 공유 폴더 읽기는 묻지 않고 거부된다", async () => {
    const { app, client } = await launchWithNews();
    const layout = dataLayout(app.dataDir);
    const sharedFile = path.join(layout.projectShared("news"), "summary", "a.md");
    await scripted.run(client, NEWS_KEY, [{ name: "write_file", input: { path: sharedFile, content: SHARED_MARKER } }]);

    const requests = await scripted.run(client, GROUP_KEY, [{ name: "read_file", input: { path: sharedFile } }]);

    const system = systemOf(requests[0]);
    for (const absent of ["Shared zone", "<shared_projects", layout.sharedDir, "news"]) expect(system, absent).not.toContain(absent);
    // T-111: the shared zone is closed in this conversation, not sealed — the third-party reason, not the seal's.
    expect(toolResultOf(requests)).toContain(APPROVAL_DENY_REASON.thirdPartyOutside);
    expect(JSON.stringify(requests)).not.toContain(SHARED_MARKER);
    expect(approvalRequests(app, client)).toEqual([]);
  });

  it("PM-19 C-50 예약 이름으로는 프로젝트를 만들 수 없다 — 사용자 스킬 폴더와 겹친다", async () => {
    const { app, client } = await launchWithNews();
    const refused = await client.request("project.new", { name: "skills" });
    expect(JSON.stringify(failureOf(refused))).toContain("reserved");
    expect(existsSync(dataLayout(app.dataDir).projectHome("skills"))).toBe(false);
    expect(payloadOf(await client.request("project.list", {}))["projects"]).toEqual(["alpha", "news"]);
  });
});

describe("소유자 명령 서비스 — 실제 조립 (명령 통합 R-3)", () => {
  it("RPC project.new 로 만든 프로젝트는 시스템 작업 큐에 정확히 1번 붙는다", async () => {
    const { app, client } = await scripted.launch();
    expect(failureOf(await client.request("project.new", { name: "once" }))).toBeUndefined();
    const added = await waitFor("시스템 작업 큐", () => {
      const ids = logsOf(app, "system_jobs.project_added").map((entry) => String(entry["projectId"]));
      return ids.includes("once") ? ids : undefined;
    });
    expect(added.filter((id) => id === "once")).toHaveLength(1);
  });

  it("RPC 는 다른 채널(telegram:dm:…)의 바인딩을 바꾸지 못한다", async () => {
    const { client } = await scripted.launch();
    expect(failureOf(await client.request("project.new", { name: "mine" }))).toBeUndefined();
    const refused = await client.request("project.use", { name: "mine", channelKey: "telegram:dm:1" });
    expect(failureOf(refused)).toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("project.new — 실제 조립 (T-121 D7 · T-162)", () => {
  it("T121-E1 REPL /project new 와 같은 project.new { name } 로 만든 프로젝트는 하는 일이 비고 Gateway 언어의 기본 말투만 들어간다", async () => {
    const { app, client } = await scripted.launch();
    expect(failureOf(await client.request("project.new", { name: "seeded" }))).toBeUndefined();
    // 기동 도우미가 Gateway 언어를 한국어로 고정한다(LC_ALL=ko_KR).
    const tone = defaultTone("ko");
    const layout = dataLayout(app.dataDir);
    const md = readFileSync(path.join(layout.projectHome("seeded"), "PROJECT.md"), "utf-8");
    expect(md).toContain(`Tone: ${tone}`);
    expect(md).not.toContain("일상적인 개인 비서");
    expect(md).not.toContain("personal assistant");
    const manifest = JSON.parse(readFileSync(layout.projectState("seeded").manifestFile, "utf-8")) as { agent?: { tone?: string } };
    expect(manifest.agent).not.toHaveProperty("tone");
  });

  it("K3·K4 조립된 Gateway 의 project.new 응답에 그 이름을 담은 첫 실행 메시지가 있고, 그 지시는 프로젝트 파일 어디에도 없다 (WM-01)", async () => {
    const { app, client } = await scripted.launch();
    const frame = await client.request("project.new", { name: "crawl", purpose: "웹 크롤링" });
    expect(failureOf(frame)).toBeUndefined();
    const kickoff = payloadOf(frame)["kickoff"];
    expect(typeof kickoff).toBe("string");
    expect(String(kickoff)).toContain("crawl");
    const lines = String(kickoff)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(2);
    const home = dataLayout(app.dataDir).projectHome("crawl");
    expect(readFileSync(path.join(home, "PROJECT.md"), "utf-8")).toContain("웹 크롤링");
    for (const file of ["PROJECT.md", "STRUCTURE.md", "todo.md", "memory.md"]) {
      const content = readFileSync(path.join(home, file), "utf-8");
      expect(lines.filter((line) => content.includes(line)), file).toEqual([]);
    }
  });
});
