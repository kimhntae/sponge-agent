/**
 * Gateway 기동 — **실제 조립**(`entrypoints/gateway/start.ts`)을 임시 데이터 폴더·빈 포트로 띄워 WS로 확인한다.
 *
 * 다른 테스트는 테스트용 조립(`test/helpers/create-app.ts`)이나 진입점의 소스 텍스트를 본다. 조립 순서가 틀려
 * "뜨긴 뜨는데 특정 경로만 죽는" 회귀는 여기서만 잡힌다. 진입점 파일(`index.ts`: 신호·마지막 방어 핸들러)은
 * 맨 아래 자식 프로세스 케이스가 본다.
 *
 * 환경: API 키·Telegram 토큰 없음(provider·Telegram·증류 유지보수는 등록되지 않는다), 홈·데이터·작업 폴더는 임시 경로.
 * 키·Telegram·claudecode가 붙은 구성은 `gateway-boot-branches.e2e.test.ts`가 띄운다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../src/adapters/channels/telegram/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { getDefaultDataLayout } from "../../src/platform/config/default-paths.js";
import { projectIdOfSessionKey } from "../../src/core/routing/session-key.js";
import { INITIAL_USER_PROFILE } from "../../src/core/projects/user-profile.js";
import { defaultTone } from "../../src/core/projects/project-seed-text.js";
import { CLEARED_ENV } from "../helpers/cleared-env.js";
import {
  boot,
  canConnect,
  connectClient,
  failureOf,
  findFreePort,
  type Booted,
  type Frame,
} from "../helpers/gateway-boot.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";
import { parseGatewayStatus } from "../../src/contracts/gateway/payloads.js";
import type { SessionSnapshot } from "../../src/contracts/sessions/store.js";
import { parseGatewayHealth } from "../helpers/gateway-health-parse.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROCESS_EVENTS = ["SIGTERM", "SIGINT", "unhandledRejection", "uncaughtException"] as const;

const listeningServers = (): number =>
  process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
/** 이 파일이 아무것도 띄우기 전의 값 — 닫힌 소켓은 조금 늦게 목록에서 빠지므로 비교는 기다리며 한다. */
const SERVERS_AT_LOAD = listeningServers();

describe("Gateway 기동 — 실제 조립", () => {
  let app: Booted;
  let client: Awaited<ReturnType<typeof connectClient>>;
  let fetchSpy: MockInstance<typeof fetch>;
  const listenersBefore = PROCESS_EVENTS.map((event) => process.listenerCount(event));

  beforeAll(async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
    app = await boot();
    client = await connectClient(app.port);
  });

  afterAll(async () => {
    client.close();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
    fetchSpy.mockRestore();
  });

  it("환경 변수의 포트로 WS 연결을 받고 핸드셰이크·ping에 답한다", async () => {
    expect(app.running.port).toBe(app.port);
    expect(client.hello["ok"]).toBe(true);
    expect((client.hello["payload"] as Frame)["type"]).toBe("hello-ok");
    expect((await client.request("system.ping"))["ok"]).toBe(true);
  });

  it("조립이 주입한 저장소·로더·실행기로 RPC가 답한다", async () => {
    const attached = await client.request("session.init", { cwd: "/tmp" });
    const sessionKey = (attached["payload"] as Frame)["sessionKey"];
    // 주입이 빠지면 메서드는 있어도 호출이 실패한다 — 조립이 넘기는 것을 하나씩 건드린다.
    for (const method of [
      "status", "project.list", "skill.list", "usage.get", "sessions.list", "models.list",
      "grants.list", "bypass.get", "context.list",
    ]) {
      expect(failureOf(await client.request(method, { sessionKey })), method).toBeUndefined();
    }
    // 세션 실행기는 Gateway보다 먼저 만들어져 전방 참조로 이어진다 — 참조가 안 채워지면 조회는 빈 값으로 넘어가고 쓰기만 실패한다.
    const set = await client.request("context.set", { sessionKey, key: "boot-test", value: "1" });
    expect(failureOf(set), "context.set").toBeUndefined();
  });

  it("K1 저장소의 prompts/에서 기본 지시문을 읽어 세션 컨텍스트 맨 앞(런타임 프롬프트)에 싣는다", async () => {
    const attached = await client.request("session.init", { cwd: "/tmp" });
    const sessionKey = (attached["payload"] as Frame)["sessionKey"];
    const inspected = await client.request("context.inspect", { sessionKey });
    expect(failureOf(inspected), "context.inspect").toBeUndefined();
    const sections = (inspected["payload"] as Frame)["sections"] as Array<{ id: string; label: string; tokens: number }>;
    const runtime = sections.find((section) => section.id === "runtimePrompt");
    expect(runtime, "런타임 프롬프트 파트").toBeDefined();
    expect(runtime!.label).toBe("런타임 프롬프트");
    expect(runtime!.tokens).toBeGreaterThan(0);
    // 조회가 돌려주는 것은 토큰 추정치다 — 글자 상한(4,000)은 단위 테스트가 실제 파일로 잠그고, 여기는 그 근처인지만 본다.
    expect(runtime!.tokens).toBeLessThanOrEqual(4000);
    // stable의 첫 파트다 — 분해 표의 순서가 조립 순서다.
    expect(sections[0]!.id).toBe("runtimePrompt");
  });

  // 사용자 프로필(명세 PM-20) — 기동이 파일을 한 번 만들고, 검증 프롬프트를 저장소의 prompts/ 에서 읽는다.
  it("UP-50 기동 뒤 공용 구역에 USER.md 가 초기 본문으로 있고, 빈 프로필은 컨텍스트 파트를 만들지 않는다", async () => {
    const profileFile = dataLayout(app.dataDir).userProfileFile;
    expect(fs.readFileSync(profileFile, "utf8")).toBe(INITIAL_USER_PROFILE);
    const events = app.logs().map((entry) => entry.event);
    expect(events).toContain("user_profile.created");
    expect(events).not.toContain("user_profile.create_failed");
    // 프롬프트 파일을 못 읽으면 이제 기동이 실패한다(run 20261018_prompt-resources D6) — 기능을 끈 채 뜨며 남기던
    // 경고는 없어졌다. 구조 점검의 "쓸 수 없음"은 모델이 없을 때 한 갈래뿐이다.
    expect(events).not.toContain("user_profile.verifier.unavailable");
    const structureUnavailable = app.logs().filter((entry) => entry.event === "project.structure_review.unavailable");
    expect(structureUnavailable.filter((entry) => entry["reason"] !== "no_provider")).toEqual([]);

    const attached = await client.request("session.init", { cwd: "/tmp" });
    const sessionKey = (attached["payload"] as Frame)["sessionKey"];
    const inspected = await client.request("context.inspect", { sessionKey });
    const sections = (inspected["payload"] as Frame)["sections"] as Array<{ id: string }>;
    expect(sections.map((section) => section.id)).not.toContain("userProfile");

    // 사용자가 손으로 채우면 다음 조립에 실린다 — 스킬 뒤, PROJECT.md 앞.
    fs.writeFileSync(profileFile, INITIAL_USER_PROFILE.replace("- Timezone:", "- Timezone: Asia/Seoul"));
    try {
      const again = await client.request("context.inspect", { sessionKey });
      const ids = ((again["payload"] as Frame)["sections"] as Array<{ id: string; label: string }>).map((section) => section.id);
      expect(ids).toContain("userProfile");
      expect(ids.indexOf("userProfile")).toBeGreaterThan(ids.indexOf("runtimePrompt"));
      if (ids.includes("projectMd")) expect(ids.indexOf("userProfile")).toBeLessThan(ids.indexOf("projectMd"));
    } finally {
      fs.writeFileSync(profileFile, INITIAL_USER_PROFILE);
    }
  });

  // 광고(`features.methods`)는 등록된 핸들러에서 만들어진다 — 손 목록이 놓쳤던 7개가 실제 조립에서 나온다.
  // 광고된 메서드를 전부 부르지는 않는다(`agent`·`sessions.delete`·`config.patch` 등 변경 메서드가 섞여 있다) —
  // 광고 = 맵이라는 동치는 단위 테스트(`in-memory-ws-gateway-advertised-methods`)가 지키고, 여기는 실제 조립의 이름을 본다.
  it("E1 hello-ok 광고에 손 목록이 놓쳤던 7개와 조립이 쓰는 메서드가 있다", () => {
    const advertised = ((client.hello["payload"] as Frame)["features"] as { methods: string[] }).methods;
    for (const name of [
      "session.init", "grants.list", "grants.revoke", "bypass.get", "bypass.set", "skill.trash", "skill.restore",
      "status", "project.list", "skill.list", "usage.get", "sessions.list", "models.list", "context.list", "context.set",
      "sessions.patch", "sessions.delete", "config.patch",
    ]) {
      expect(advertised, name).toContain(name);
    }
    expect(advertised.some((name) => name.startsWith("agents."))).toBe(true);
    expect(advertised[0]).toBe("connect");
    expect(new Set(advertised).size).toBe(advertised.length);
  });

  it("오류 없이 뜨고, 프로세스 전역에 손대지 않고, 기동 로그가 순서대로 남는다", () => {
    const entries = app.logs();
    expect(entries.filter((entry) => entry.level === "error")).toEqual([]);
    const events = entries.map((entry) => entry.event);
    const order = ["sandbox.init", "mcp.server.started", "gateway.started"].map((event) => events.indexOf(event));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(events.filter((event) => event === "gateway.started")).toHaveLength(1);

    expect(app.exits).toEqual([]);
    expect(app.stderr).toHaveLength(1);
    // T-401 — the boot helper starts the Gateway in Korean, so the warning follows that language.
    expect(app.stderr[0]).toContain("API 키가 없습니다");
    expect(app.stderr[0]).not.toContain("No API keys found");
    // 신호·마지막 방어 핸들러는 진입점(index.ts)의 몫이다 — 조립은 걸지 않는다.
    expect(PROCESS_EVENTS.map((event) => process.listenerCount(event))).toEqual(listenersBefore);
    const outbound = fetchSpy.mock.calls.map(([input]) => String(input instanceof Request ? input.url : input));
    expect(outbound.filter((url) => !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url))).toEqual([]);
    expect(fs.existsSync(path.join(app.dataDir, "run", "gateway.pid"))).toBe(true);
  });

  it("T-1538 훅 등록이 끝나면 실행 순서를 로그 한 줄로 남긴다 — 일일 로그 → 출처 기록 → 쓰기 감시 → 보호 파일 감사", () => {
    const lines = app.logs().filter((entry) => entry.event === "hooks.registered");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "info", component: "hook-registry" });
    expect(lines[0]!["names"]).toEqual(["daily-log", "provenance", "write-guard", "protected-set-auditor"]);
  });

  // 아래 둘은 실패 응답을 만든다 — 위 "오류 없이 뜨고…"가 error 로그 0건을 단언하므로 그 뒤에 둔다.
  it("E2 새로 광고되는 메서드는 부작용 없는 입력으로 불러도 unknown method가 아니다", async () => {
    const attached = await client.request("session.init", { cwd: "/tmp" });
    const sessionKey = (attached["payload"] as Frame)["sessionKey"];
    // 존재하지 않는 대상 — 저장소·권한에 쓰기가 없다. `bypass.set`은 상태를 바꾸므로 부르지 않는다(광고는 E1이 본다).
    for (const [method, params] of [
      ["skill.trash", { sessionKey }],
      ["skill.restore", { sessionKey, entry: "no-such-trash-entry" }],
      ["grants.revoke", { sessionKey, n: 9999 }],
    ] as const) {
      const failure = JSON.stringify(failureOf(await client.request(method, params)) ?? "");
      expect(failure, method).not.toMatch(/unknown method/);
    }
  });

  it("E3 광고에 없는 이름은 호출해도 unknown method다", async () => {
    const response = await client.request("no.such.method");
    expect(response["ok"]).toBe(false);
    expect(JSON.stringify(failureOf(response))).toMatch(/unknown method/);
  });

  // An ok reply for an unknown id would let a UI show "deleted" while nothing changed — the code and reason must reach the WS client.
  it("E4 없는 agentId 의 agents.delete·agents.update 는 WS 응답으로 INVALID_REQUEST 와 unknown agentId 사유가 온다", async () => {
    for (const [method, params] of [
      ["agents.delete", { agentId: "ghost-e4" }],
      ["agents.update", { agentId: "ghost-e4", identity: { name: "x" } }],
    ] as const) {
      const response = await client.request(method, params);
      expect(response["ok"], method).toBe(false);
      expect(failureOf(response), method).toMatchObject({ code: "INVALID_REQUEST", message: "unknown agentId: ghost-e4" });
    }
  });

  // A derived field (usage etc.) accepted here would silently falsify statistics; a missing key answered ok would fake a change.
  it("E4b sessions.patch 는 파생 필드·없는 sessionKey 를 WS 응답으로 INVALID_REQUEST 와 사유로 거부하고 값을 바꾸지 않는다", async () => {
    const attached = await client.request("session.init", { cwd: "/tmp" });
    const sessionKey = String((attached["payload"] as Frame)["sessionKey"]);

    // Control: an editable field is accepted, so the rejections below are about the field and not about the key.
    const accepted = await client.request("sessions.patch", { sessionKey, label: "e4b-label" });
    expect(accepted["ok"], JSON.stringify(accepted)).toBe(true);

    // Only the fields the rejected patches aim at are compared: the whole reply carries timestamps and ids.
    const readSession = async (): Promise<SessionSnapshot> => {
      const response = await client.request("sessions.get", { sessionKey });
      return (response["payload"] as Frame)["session"] as SessionSnapshot;
    };
    const before = await readSession();
    // Two missing `usage` objects would compare equal.
    expect(before.usage.totalRuns).toEqual(expect.any(Number));

    const derived = await client.request("sessions.patch", { sessionKey, usage: { totalRuns: 999 } });
    expect(derived["ok"]).toBe(false);
    expect(failureOf(derived)).toMatchObject({ code: "INVALID_REQUEST", message: "sessions.patch accepts only label and tags" });

    const missing = await client.request("sessions.patch", { sessionKey: "project:ghost-e4b:cli:main", label: "x" });
    expect(missing["ok"]).toBe(false);
    expect(failureOf(missing)).toMatchObject({ code: "INVALID_REQUEST", message: "unknown sessionKey: project:ghost-e4b:cli:main" });

    const after = await readSession();
    expect(after.label).toBe("e4b-label");
    expect(after.usage).toEqual(before.usage);
  });

  it("session.init — 키 없이 붙으면 CLI 기본 세션이 되고, 다른 채널의 세션 키는 거부한다", async () => {
    const attached = await client.request("session.init", { cwd: "/tmp" });
    expect(attached["ok"]).toBe(true);
    const payload = attached["payload"] as Frame;
    expect(payload["ok"]).toBe(true);
    expect(payload["sessionKey"]).toMatch(/^project:.+:cli:main$/);
    expect(payload["workspaceDir"]).toContain(app.dataDir);

    const projectId = String(payload["sessionKey"]).split(":")[1]!;
    const telegramKey = chatIdToSessionKey(12345, projectId);
    const rejected = await client.request("session.init", { sessionKey: telegramKey, cwd: "/tmp" });
    expect((rejected["payload"] as Frame | undefined)?.["ok"] ?? rejected["ok"]).toBe(false);
  });

  it("session.init 의 telegramBound 는 그 프로젝트에 Telegram 대화가 묶여 있을 때만 참이다", async () => {
    const attached = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
    const sessionKey = String(attached["sessionKey"]);
    const projectId = sessionKey.split(":")[1]!;
    expect(attached["telegramBound"]).toBe(false);

    const store = new ProjectStore({ dataDir: app.dataDir });
    expect(store.setBinding(telegramBindingKey(424242), projectId)).toBe(true);
    // The binding stays for the rest of this describe; no later case reads `telegramBound`.
    const bound = (await client.request("session.init", { sessionKey, cwd: "/tmp" }))["payload"] as Frame;
    expect(bound["telegramBound"]).toBe(true);
  });

  it("PM-17 Telegram 이 꺼진 조립에서도 WS 는 Telegram 그룹·토픽 세션 키로 붙지 못한다", async () => {
    const attached = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
    const projectId = String(attached["sessionKey"]).split(":")[1]!;
    for (const key of [chatIdToSessionKey(-1001234567890, projectId), chatIdToSessionKey(-100555, projectId, 7)]) {
      const rejected = (await client.request("session.init", { sessionKey: key, cwd: "/tmp" }))["payload"] as Frame;
      expect(rejected["ok"]).toBe(false);
    }
  });

  // 옛 소스 텍스트 단언(`session-attach-wiring`·`workspace-dir-wiring`)이 지키던 것 — 띄운 조립의 응답으로 본다.
  it("PM-14·PM-16 session.init 정상 응답은 신뢰와 세션의 집을 싣고, 거부는 사유와 경고 한 건을 남기며 연결을 오염시키지 않는다", async () => {
    const attached = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
    const sessionKey = String(attached["sessionKey"]);
    const projectId = sessionKey.split(":")[1]!;
    // 신뢰는 소유자 세션 값, 작업 폴더는 세션의 집이다(CLI를 켠 위치 `/tmp`가 아니다).
    expect(attached["trust"]).toEqual({ reach: "owner-only", trust: "live-owner" });
    expect(attached["workspaceDir"]).toBe(dataLayout(app.dataDir).projectHome(projectId));

    const telegramKey = chatIdToSessionKey(67890, projectId);
    const rejected = (await client.request("session.init", { sessionKey: telegramKey, cwd: "/tmp" }))["payload"] as Frame;
    expect(rejected["ok"]).toBe(false);
    expect(rejected["reason"]).toBe("이 세션 키는 다른 채널의 세션입니다 — CLI/WS 연결로 붙을 수 없습니다.");
    const warnings = app.logs().filter((entry) => entry.event === "gateway.session.init.channel_owned_key");
    expect(warnings.filter((entry) => entry["sessionKey"] === telegramKey)).toMatchObject([{ level: "warn" }]);

    // 같은 연결의 정상 세션 키는 이어서 붙는다.
    const again = (await client.request("session.init", { sessionKey, cwd: "/tmp" }))["payload"] as Frame;
    expect(again["ok"]).toBe(true);
  });

  it("G1 session.init 의 bypass 는 조립된 bypass 저장소 값이다 — 켠 키만 참, 다른 키와 reset 뒤는 거짓 (T-1213)", async () => {
    const main = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
    const projectId = String(main["sessionKey"]).split(":")[1]!;
    const key = `project:${projectId}:cli:t1213`;
    const init = async (sessionKey: string) =>
      ((await client.request("session.init", { sessionKey, cwd: "/tmp" }))["payload"] as Frame)["bypass"];

    expect(await init(key)).toBe(false);
    expect(failureOf(await client.request("bypass.set", { sessionKey: key, on: true }))).toBeUndefined();
    expect(await init(key)).toBe(true);
    expect(await init(String(main["sessionKey"]))).toBe(false);
    expect(failureOf(await client.request("sessions.reset", { sessionKey: key }))).toBeUndefined();
    expect(await init(key)).toBe(false);
    // Later cases attach the main session again.
    await init(String(main["sessionKey"]));
  });
});

/**
 * 신규 설치의 첫 기동 — 프로젝트가 하나도 없어 `state/projects`가 아직 없다. 위 describe는 `session.init`으로 프로젝트를
 * 만들기 때문에 이 상태를 보지 못하므로 따로 띄운다. 이 e2e 풀(`vmForks`)에서는 Node 내장 오류가 `instanceof Error`가
 * 아니라서, "폴더 없음"을 그것으로 판정하던 때는 여기서만 `status`·`health`·`sessions.list`가 실패했다.
 */
describe("Gateway 기동 — 새 데이터 폴더(프로젝트 없음)", () => {
  // T-2337 — a wide folder that is there is narrowed; a missing one is not made, and what is inside or behind a link is left alone.
  it("SA-17 넓은 sponge 폴더를 700 으로 좁히고, 그 속과 링크 대상은 그대로 둔다", async () => {
    let outside = "";
    const app = await boot({}, {
      prepare: () => {
        const layout = getDefaultDataLayout();
        outside = path.join(layout.root, "..", "outside");
        for (const dir of [layout.configDir, layout.stateDir, path.join(layout.projectsDir, "demo"), outside]) fs.mkdirSync(dir, { recursive: true });
        for (const dir of [layout.root, layout.configDir, layout.stateDir, layout.projectsDir]) fs.chmodSync(dir, 0o775);
        for (const dir of [path.join(layout.projectsDir, "demo"), outside]) fs.chmodSync(dir, 0o755);
        fs.symlinkSync(outside, layout.sharedDir);
      },
    });
    try {
      const layout = dataLayout(app.dataDir);
      const modeOf = (dir: string) => fs.statSync(dir).mode & 0o777;
      expect([layout.root, layout.configDir, layout.stateDir, layout.projectsDir].map(modeOf)).toEqual([0o700, 0o700, 0o700, 0o700]);
      expect([path.join(layout.projectsDir, "demo"), outside].map(modeOf)).toEqual([0o755, 0o755]);
      expect(fs.lstatSync(layout.sharedDir).isSymbolicLink()).toBe(true);
    } finally {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("SA-18 없는 config·projects 를 시작이 만들지 않고, 좁히지 못했다는 기록도 없다", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    try {
      expect((await client.request("system.ping"))["ok"]).toBe(true);
      const layout = dataLayout(app.dataDir);
      expect([layout.configDir, layout.projectsDir].map((dir) => fs.existsSync(dir))).toEqual([false, false]);
      expect(app.logs().map((entry) => entry.event)).not.toContain("data.dir_not_narrowed");
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("프로젝트 폴더가 없어도 status·health·sessions.list가 답하고 예약 작업 읽기 실패가 남지 않는다", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    try {
      // 전제: RPC를 부르기 전에 프로젝트 상태 폴더가 없어야 "새 데이터 폴더"다.
      expect(fs.existsSync(path.join(app.dataDir, "state", "projects"))).toBe(false);

      for (const method of ["status", "health", "sessions.list"]) {
        const response = await client.request(method);
        expect(failureOf(response), method).toBeUndefined();
        expect(response["ok"], method).toBe(true);
      }

      const events = app.logs().map((entry) => entry.event);
      expect(events).not.toContain("cron.persist.load_failed");
      expect(app.exits).toEqual([]);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  // The CLI's first entry goes through the same creation service as `project new` (T-1565).
  it("T-1565 프로젝트 0개에서 session.init 은 daily 를 생성 서비스로 만든다 — 표시 언어 말투·공통 로그, 두 번째는 다시 만들지 않는다", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    const count = (event: string): number => app.logs().filter((entry) => entry.event === event).length;
    try {
      const first = await client.request("session.init", { cwd: "/tmp" });
      expect(failureOf(first)).toBeUndefined();
      expect((first["payload"] as Frame)["sessionKey"]).toBe("project:daily:cli:main");

      const store = new ProjectStore({ dataDir: app.dataDir });
      expect(fs.readFileSync(path.join(store.projectDir("daily"), "PROJECT.md"), "utf8")).toContain(`Tone: ${defaultTone("ko")}`);
      const created = app.logs().filter((entry) => entry.event === "gateway.project.new");
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ described: false });
      expect(store.resolveBinding(String(created[0]?.["channelKey"]))).toBe("daily");
      expect(count("projects.quickstart.created")).toBe(1);
      expect(count("system_jobs.project_added")).toBe(1);

      expect(failureOf(await client.request("session.init", { cwd: "/tmp" }))).toBeUndefined();
      expect(count("gateway.project.new")).toBe(1);
      expect(count("projects.quickstart.created")).toBe(1);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("Gateway 기동 — health 의 레인 칸", () => {
  it("H-30 실제 조립된 Gateway 의 health 가 lanes 를 0/0/0 으로 싣고 계약 파서를 통과한다", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    try {
      const response = await client.request("health");
      expect(response["ok"]).toBe(true);
      const parsed = parseGatewayHealth(response["payload"]);
      expect(parsed).toBeDefined();
      expect(parsed!.lanes).toEqual({ running: 0, queued: 0, maxQueued: 0 });
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("LW-40 gateway.log 에 쓰는 실제 조립 Gateway 의 health·status 가 logWriteErrors 0 을 싣는다", async () => {
    // fileLog: 기록용 sink 를 넣지 않는다 — 넣으면 셈 배선이 빠져도 이 테스트가 잡지 못한다.
    const app = await boot({}, { fileLog: true });
    const client = await connectClient(app.port);
    try {
      const health = parseGatewayHealth((await client.request("health"))["payload"]);
      const status = parseGatewayStatus((await client.request("status"))["payload"]);
      expect(health?.logWriteErrors).toBe(0);
      expect(status?.logWriteErrors).toBe(0);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("SW-40 실제 조립 Gateway 의 status 가 대화 기록·세션 파일 쓰기 실패를 매번 새로 읽어 싣는다 (T-1544)", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    try {
      const attached = await client.request("session.init", { cwd: "/tmp" });
      const sessionKey = String((attached["payload"] as Frame)["sessionKey"]);
      const before = parseGatewayStatus((await client.request("status"))["payload"]);
      expect(before).toBeDefined();
      expect("transcriptWriteErrors" in (before ?? {})).toBe(false);
      expect("sessionStoreWriteErrors" in (before ?? {})).toBe(false);

      // A regular file where the project's state folder should be: every later write under it fails on disk.
      const stateDir = dataLayout(app.dataDir).projectState(projectIdOfSessionKey(sessionKey)).dir;
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(stateDir), { recursive: true });
      fs.writeFileSync(stateDir, "not a folder");
      expect(failureOf(await client.request("chat.inject", { sessionKey, role: "user", content: "lost" }))).toBeUndefined();
      await client.request("sessions.patch", { sessionKey, label: "lost" });

      let after = parseGatewayStatus((await client.request("status"))["payload"]);
      for (let i = 0; i < 50 && (after?.transcriptWriteErrors === undefined || after.sessionStoreWriteErrors === undefined); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        after = parseGatewayStatus((await client.request("status"))["payload"]);
      }
      expect(after?.transcriptWriteErrors).toBeGreaterThanOrEqual(1);
      expect(after?.sessionStoreWriteErrors).toBeGreaterThanOrEqual(1);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("PW-50 실제 조립 Gateway 의 health·status 가 같은 channels 를 싣는다", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    try {
      const health = parseGatewayHealth((await client.request("health"))["payload"]);
      const status = parseGatewayStatus((await client.request("status"))["payload"]);
      expect(status?.channels).toEqual(health?.channels);
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("Gateway 종료 — 띄운 것을 남기지 않는다", () => {
  it("shutdown·dispose 뒤 pid 파일이 없고 포트가 닫히며, 같은 프로세스에서 다시 띄울 수 있다", async () => {
    for (let round = 0; round < 2; round += 1) {
      const app = await boot();
      expect(await canConnect(app.port)).toBe(true);

      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      await app.running.dispose(); // 두 번 불러도 해가 없다

      expect(app.exits).toEqual([0]);
      expect(fs.existsSync(path.join(app.dataDir, "run", "gateway.pid"))).toBe(false);
      expect(await canConnect(app.port)).toBe(false);
      await vi.waitFor(() => expect(listeningServers()).toBe(SERVERS_AT_LOAD), { timeout: 5_000, interval: 50 });
      app.cleanup();
    }
  });

  /** 종료 절차만 거친 Gateway의 로그 — `dispose()`를 부르기 전이라 정리는 `shutdown`이 한 것이다. */
  /** The resources `start.ts` releases on shutdown. */
  const RESOURCE_NAMES = ["browser", "claudecode-sessions", "mcp-server", "model-list-refresh", "shell-manager", "telegram-token-watch", "wake-signal"];

  async function shutdownLog() {
    const app = await boot();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    const entries = app.logs() as Array<Record<string, unknown>>;
    return { app, entries, events: entries.map((entry) => entry["event"]) };
  }

  it("T-E1 shutdown만으로 MCP 서버·영속 셸·모델 목록 갱신 타이머 정리가 각각 한 번씩 로그로 남는다(dispose()를 부르기 전)", async () => {
    const { app, entries } = await shutdownLog();
    try {
      const disposed = entries.filter((entry) => entry["event"] === "gateway.resource.disposed");
      // Asserted by name, not count: each listed resource is released exactly once.
      expect(disposed.map((entry) => entry["name"]).sort()).toEqual(RESOURCE_NAMES);
      expect(entries.filter((entry) => entry["event"] === "gateway.resource.dispose.failed")).toHaveLength(0);
      expect(entries.filter((entry) => entry["event"] === "gateway.resource.dispose.timeout")).toHaveLength(0);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-E2 자원 정리 로그는 gateway.shutdown 보다 앞이다(정리가 끝난 뒤에 종료를 알린다)", async () => {
    const { app, events } = await shutdownLog();
    try {
      const shutdownAt = events.indexOf("gateway.shutdown");
      const disposedAt = events.map((event, index) => (event === "gateway.resource.disposed" ? index : -1)).filter((index) => index >= 0);
      expect(shutdownAt).toBeGreaterThan(-1);
      expect(disposedAt).toHaveLength(RESOURCE_NAMES.length);
      for (const index of disposedAt) expect(index).toBeLessThan(shutdownAt);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-E3 정리가 붙어도 종료 코드는 0이고 강제 종료 로그가 없다", async () => {
    const { app, events } = await shutdownLog();
    try {
      expect(app.exits).toEqual([0]);
      expect(events).not.toContain("gateway.shutdown.forced");
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("E2E-1 종료 로그 순서: run 거두기 → 쓰기 큐 비우기(대화 기록·세션 저장소) → 자원 정리 → gateway.shutdown (T-1230)", async () => {
    const { app, entries, events } = await shutdownLog();
    try {
      const abortAll = entries.filter((entry) => entry["event"] === "agent.run.abort_all");
      expect(abortAll).toEqual([expect.objectContaining({ reason: "shutdown", aborted: 0 })]);
      const settled = entries.filter((entry) => entry["event"] === "gateway.writes.settled");
      expect(settled.map((entry) => entry["name"]).sort()).toEqual(["session-store", "transcript"]);
      expect(events).not.toContain("gateway.writes.settle.timeout");
      expect(events).not.toContain("gateway.writes.settle.failed");

      const abortAt = events.indexOf("agent.run.abort_all");
      const settledAt = events.map((event, index) => (event === "gateway.writes.settled" ? index : -1)).filter((index) => index >= 0);
      const disposedAt = events.indexOf("gateway.resource.disposed");
      const shutdownAt = events.indexOf("gateway.shutdown");
      for (const index of settledAt) {
        expect(index).toBeGreaterThan(abortAt);
        expect(index).toBeLessThan(disposedAt);
      }
      expect(disposedAt).toBeLessThan(shutdownAt);
      // Settling writes is not resource cleanup: the disposed names stay the resources.
      const disposed = entries.filter((entry) => entry["event"] === "gateway.resource.disposed");
      expect(disposed.map((entry) => entry["name"]).sort()).toEqual(RESOURCE_NAMES);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("E2E-2 세션을 쓴 직후 기다리지 않고 종료해도 dispose() 전에 세션 파일에 그 자리가 있다 (T-1230)", async () => {
    const app = await boot();
    const client = await connectClient(app.port);
    try {
      const attached = (await client.request("session.init", { cwd: "/tmp" }))["payload"] as Frame;
      const sessionKey = String(attached["sessionKey"]);
      const projectId = sessionKey.split(":")[1]!;
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });

      const storeFile = dataLayout(app.dataDir).projectState(projectId).sessionStoreFile;
      const onDisk = JSON.parse(fs.readFileSync(storeFile, "utf-8")) as Record<string, unknown>;
      expect(Object.keys(onDisk)).toContain(sessionKey);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });

  it("T-E4 종료가 이미 정리한 뒤의 dispose()는 두 번 불러도 던지지 않고 새 실패 로그를 만들지 않는다", async () => {
    const { app } = await shutdownLog();
    try {
      await app.running.dispose();
      await app.running.dispose();
      const events = app.logs().map((entry) => entry.event);
      expect(events.filter((event) => event === "gateway.resource.dispose.failed")).toHaveLength(0);
    } finally {
      app.cleanup();
    }
  });
});

// `tsx` 래퍼를 거치지 않는다 — 래퍼는 자식의 답이 늦으면 SIGKILL 해 종료 코드가 래퍼의 것이 된다(T-2223).
// 상시 모드 서비스 정의와 같은 `node --import` 형태라 보는 종료 코드가 Gateway 자신의 것이다.
function spawnEntry(env: NodeJS.ProcessEnv, preload: readonly string[] = []): ReturnType<typeof spawn> {
  return spawn(process.execPath, ["--import", "tsx", ...preload.flatMap((file) => ["--import", file]), path.join(ROOT, "src/entrypoints/gateway/index.ts")], {
    cwd: ROOT,
    env,
    stdio: "ignore",
  });
}

describe("Gateway 진입점 — 실제 프로세스", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) cleanupDir(dir); });

  it("index.ts로 띄우면 WS에 답하고, SIGTERM에 pid 파일을 지우고 종료 코드 0으로 끝난다", async () => {
    dir = makeTempDir("sponge-gateway-entry-");
    const port = await findFreePort();
    const env: NodeJS.ProcessEnv = { ...process.env, SPONGE_DATA_DIR: dir, SPONGE_WORKING_DIR: dir, PORT: String(port) };
    for (const name of CLEARED_ENV) delete env[name];
    const child = spawnEntry(env);
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      await vi.waitFor(async () => expect(await canConnect(port)).toBe(true), { timeout: 30_000, interval: 200 });
      // 연결을 쥔 채로 신호를 보낸다 — 먼저 끊으면 남을 사유가 없어 idle 종료가 돌고, 신호 핸들러 없이도 같은 결과가 난다.
      const client = await connectClient(port);
      expect((await client.request("system.ping"))["ok"]).toBe(true);
      expect(fs.existsSync(path.join(dir, "run", "gateway.pid"))).toBe(true);
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited).toBe(0);
    expect(fs.existsSync(path.join(dir, "run", "gateway.pid"))).toBe(false);
  });

  it("WM-02 실제 프로세스가 뜬 뒤 데이터 폴더 바로 아래에는 종류별 폴더 6개뿐이고 게이트웨이 로그가 있다", async () => {
    dir = makeTempDir("sponge-gateway-layout-");
    // config/ is written by setup, not by the Gateway — seed it the way an installed user's folder has it.
    fs.mkdirSync(path.join(dir, "config"), { recursive: true });
    fs.writeFileSync(path.join(dir, "config", "sponge.config.json"), "{}\n");
    const port = await findFreePort();
    const env: NodeJS.ProcessEnv = { ...process.env, SPONGE_DATA_DIR: dir, SPONGE_WORKING_DIR: dir, PORT: String(port) };
    for (const name of CLEARED_ENV) delete env[name];
    const child = spawnEntry(env);
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    try {
      await vi.waitFor(async () => expect(await canConnect(port)).toBe(true), { timeout: 30_000, interval: 200 });
      const client = await connectClient(port);
      // session.init creates the first project (projects/ appears then).
      expect((await client.request("session.init", { cwd: "/tmp" }))["ok"]).toBe(true);
      const top = fs.readdirSync(dir, { withFileTypes: true });
      expect(top.filter((entry) => !entry.isDirectory()).map((entry) => entry.name)).toEqual([]);
      expect(top.map((entry) => entry.name).sort()).toEqual(["config", "logs", "projects", "run", "shared", "state"]);
      expect(fs.existsSync(path.join(dir, "logs", "gateway.log"))).toBe(true);
    } finally {
      child.kill("SIGTERM");
    }
    expect(await exited).toBe(0);
  });

  // 종료 신호를 받는 때 셋(T-2206). 서비스 관리자는 0 이 아닌 종료를 되살리므로, 켜지는 중에 받은 신호도 0 으로 끝나야 한다.
  // 신호로 죽은 프로세스는 `code` 가 null 이라 둘 다 본다.
  interface Exit { readonly code: number | null; readonly signal: NodeJS.Signals | null }

  /** 진입점을 띄워 `act` 를 하고 끝난 모양을 돌려준다. 대기 상한은 첫 접속 한도(60초)보다 짧다 — 그 종료를 신호의 결과로 읽지 않는다. */
  async function exitOfEntry(
    extraEnv: NodeJS.ProcessEnv,
    preload: readonly string[],
    act: (child: ReturnType<typeof spawn>, port: number) => Promise<void> = async () => {},
  ): Promise<Exit> {
    const port = await findFreePort();
    const env: NodeJS.ProcessEnv = { ...process.env, SPONGE_DATA_DIR: dir, SPONGE_WORKING_DIR: dir, PORT: String(port) };
    for (const name of CLEARED_ENV) delete env[name];
    const child = spawnEntry({ ...env, ...extraEnv }, preload);
    let exit: Exit | undefined;
    const exited = new Promise<void>((resolve) => child.once("exit", (code, signal) => { exit = { code, signal }; resolve(); }));
    try {
      await act(child, port);
      await vi.waitFor(() => expect(exit, "신호 뒤 프로세스 종료").toBeDefined(), { timeout: 30_000, interval: 50 });
      return exit!;
    } finally {
      if (exit === undefined) child.kill("SIGKILL");
      await exited;
    }
  }

  const pidFileExists = (): boolean => fs.existsSync(path.join(dir!, "run", "gateway.pid"));
  /** `gateway.log` 의 `gateway.shutdown` 줄들. */
  function shutdownEntries(): Array<Record<string, unknown>> {
    const file = path.join(dir!, "logs", "gateway.log");
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry["event"] === "gateway.shutdown");
  }

  const SIGNALS = ["SIGTERM", "SIGINT"] as const;
  const selfSignal = (at: "before" | "after", name: string): [NodeJS.ProcessEnv, string[]] => [
    { SELF_SIGNAL_AT: at, SELF_SIGNAL_NAME: name, SELF_SIGNAL_MARK: path.join(dir!, "signal-sent") },
    [path.join(ROOT, "test/helpers/signal-self-at-listen.mjs")],
  ];
  const sentMark = (): string => fs.readFileSync(path.join(dir!, "signal-sent"), "utf8");

  it.each(SIGNALS)("포트를 열기 전에 받은 %s 는 종료 코드 0 으로 바로 끝난다(pid 파일도 종료 로그도 없다)", async (name) => {
    dir = makeTempDir("sponge-gateway-early-");
    const exit = await exitOfEntry(...selfSignal("before", name));
    expect(sentMark()).toBe(name);
    expect(exit).toEqual({ code: 0, signal: null });
    expect(pidFileExists()).toBe(false);
    expect(shutdownEntries()).toEqual([]);
  });

  it.each(SIGNALS)("포트를 연 직후에 받은 %s 도 종료 코드 0 으로 끝난다", async (name) => {
    dir = makeTempDir("sponge-gateway-early-");
    const exit = await exitOfEntry(...selfSignal("after", name));
    expect(sentMark()).toBe(name);
    expect(exit).toEqual({ code: 0, signal: null });
    // 조립이 그 사이 끝났는지는 부하가 정한다. 종료 절차를 돌았다면 끝까지 돈 것이다.
    if (shutdownEntries().length > 0) expect(pidFileExists()).toBe(false);
  });

  it.each(SIGNALS)("조립이 끝난 뒤에 받은 %s 는 종료 절차를 거쳐 그 신호를 로그에 남긴다", async (name) => {
    dir = makeTempDir("sponge-gateway-entry-");
    const exit = await exitOfEntry({}, [], async (child, port) => {
      await vi.waitFor(async () => expect(await canConnect(port)).toBe(true), { timeout: 30_000, interval: 200 });
      // 연결을 쥔 채로 신호를 보낸다 — 먼저 끊으면 idle 종료가 돈다.
      const client = await connectClient(port);
      expect((await client.request("system.ping"))["ok"]).toBe(true);
      child.kill(name);
    });
    expect(exit).toEqual({ code: 0, signal: null });
    expect(pidFileExists()).toBe(false);
    expect(shutdownEntries()).toEqual([expect.objectContaining({ reason: "signal", signal: name })]);
  });
});
