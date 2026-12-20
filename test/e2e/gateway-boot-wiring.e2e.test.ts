/**
 * Gateway 기동 — 조립의 **배선**을 띄워서 확인한다(경고 라우팅·놓친 알림 보관함·세션 거부·훅 폴더 일치·포트 관문).
 *
 * 예전에는 이것을 진입점 소스(`start.ts`)를 글자로 읽는 정규식이 지켰다 — 들여쓰기와 블록 경계에 묶여 조립을 나눌 때마다
 * 다시 맞춰야 했고, 글자는 그대로인데 동작이 틀린 경우는 못 잡았다. 여기서는 실제 조립을 띄우고 결과를 본다.
 * 케이스 제목의 `G-1`·`W2`·`T-38` 등은 그 옛 단언의 ID다(같은 변이로 이 케이스가 실패하는 것을 확인하고 옛 단언을 지웠다).
 *
 * 감사 경고 경로는 **붙잡아 둔 run**으로 구동한다: `fetch` 대역이 Anthropic 요청을 받으면 해제될 때까지 응답을 미룬다.
 * 요청이 도착했다는 것은 `before_run`(보호 파일 스냅샷)이 끝났다는 증거이므로, 그 사이에 파일을 바꾼 뒤 풀면(401)
 * 실제 훅 경로(`after_run` 대조 → 경고 → 라우팅)가 처음부터 끝까지 돈다.
 *
 * 부정 단언("그 창에는 안 간다")은 양성 장벽 뒤에서만 한다: 경고가 보내졌고(`alert_sent` 로그) 받아야 할 쪽이 받았고
 * 받지 않아야 할 창이 그 뒤의 `system.ping`에 답했다 — 같은 연결의 프레임은 순서대로 오므로 그 뒤에는 더 올 것이 없다.
 *
 * 대역: 외부 호출은 나가지 않는다(Anthropic 요청은 401, grammy `Bot`은 대체).
 * 닿지 않는 것(Telegram 실제 전송, 실제 LLM, `sandbox`가 받은 훅 폴더)은 `gateway-boot-branches.e2e.test.ts` 머리 주석의 허용 목록·통합 TC의 몫이다.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { runtimeText } from "../../src/app/agent/runtime-text.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import {
  boot,
  connectClient,
  failureOf,
  findFreePort,
  GatewayExit,
  type Booted,
  type Frame,
} from "../helpers/gateway-boot.js";
import { assertRunEndedAs } from "../helpers/scripted-gateway-diagnostics.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";

/** grammy 대역이 본 것 — `Bot` 생성, `start()` 시점의 pid 파일, `api.sendMessage` 호출. */
const bot = vi.hoisted(() => ({
  tokens: [] as string[],
  /** `start()`가 불린 시점의 pid 파일 내용(없으면 undefined). */
  pidFileAtStart: [] as Array<string | undefined>,
  sent: [] as Array<{ chatId: unknown; text: string; options: unknown }>,
  /** The `message:text` handler the adapter registered last. */
  onText: undefined as ((ctx: unknown) => Promise<void>) | undefined,
}));
vi.mock("grammy", async () => {
  const nodeFs = await import("node:fs");
  const nodePath = await import("node:path");
  const readPidFile = (): string | undefined => {
    try {
      return nodeFs.readFileSync(nodePath.join(process.env["SPONGE_DATA_DIR"] ?? "", "run", "gateway.pid"), "utf-8");
    } catch {
      return undefined;
    }
  };
  return {
    Bot: vi.fn().mockImplementation(function (token: string) {
      bot.tokens.push(token);
      return {
        callbackQuery: vi.fn(),
        on: vi.fn((event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === "message:text") bot.onText = handler;
        }),
        command: vi.fn(),
        use: vi.fn(),
        catch: vi.fn(),
        start: vi.fn(async () => void bot.pidFileAtStart.push(readPidFile())),
        stop: vi.fn(async () => undefined),
        api: {
          config: { use: vi.fn() },
          sendMessage: vi.fn(async (chatId: unknown, text: string, options?: unknown) => {
            bot.sent.push({ chatId, text, options });
            return {};
          }),
        },
      };
    }),
    InlineKeyboard: vi.fn().mockImplementation(function () {
      const keyboard = { text: () => keyboard, row: () => keyboard };
      return keyboard;
    }),
  };
});

const ANTHROPIC_HOST = "https://api.anthropic.com/";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 10_000, interval: 25 };

/** 붙잡아 둔 Anthropic 요청. `active`인 동안 도착한 요청은 `release()`가 풀 때까지 응답하지 않는다. */
const held = { active: false, pending: [] as Array<() => void> };
let fetchSpy: MockInstance<typeof fetch>;

beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    if (url.startsWith(ANTHROPIC_HOST) && held.active) {
      await new Promise<void>((resolve) => held.pending.push(resolve));
    }
    return new Response(
      JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  });
});
afterAll(() => fetchSpy.mockRestore());

function holdRuns(): void {
  held.active = true;
}
function releaseRuns(): void {
  held.active = false;
  for (const resolve of held.pending.splice(0)) resolve();
}

type Client = Awaited<ReturnType<typeof connectClient>>;

const cleanups: Array<() => void | Promise<void>> = [];
/** Apps this test launched — `runWithMutation` reads their logs when a run ends other than expected. */
const launched: Booted[] = [];
beforeEach(() => {
  bot.tokens.length = 0;
  bot.pidFileAtStart.length = 0;
  bot.sent.length = 0;
});
afterEach(async () => {
  releaseRuns();
  launched.length = 0;
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** 키가 있는 구성으로 띄운다(run이 실행기까지 닿아야 감사 훅이 돈다). 종료는 `afterEach`가 한다. */
async function launch(env: Readonly<Record<string, string>> = {}): Promise<Booted> {
  const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake", ...env });
  launched.push(app);
  cleanups.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  return app;
}

async function connect(app: Booted): Promise<Client> {
  const client = await connectClient(app.port);
  cleanups.push(() => client.close());
  return client;
}

const cliKey = (projectId: string): string => storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });

async function createProject(client: Client, name: string): Promise<void> {
  expect(failureOf(await client.request("project.new", { name })), `project.new ${name}`).toBeUndefined();
}

/** 연결이 이 세션을 연다(프로젝트가 연결에 기록된다). 응답 payload를 돌려준다. */
async function attach(client: Client, sessionKey: string, extra: Frame = {}): Promise<Frame> {
  const response = await client.request("session.init", { sessionKey, cwd: "/tmp", ...extra });
  return response["payload"] as Frame;
}

const logsOf = (app: Booted, event: string): Array<Record<string, unknown>> =>
  app.logs().filter((entry) => entry.event === event);

const alertSent = (app: Booted, count = 1): Promise<void> =>
  vi.waitFor(() => expect(logsOf(app, "protected_set.alert_sent")).toHaveLength(count), WAIT);

const securityAlerts = (client: Client): Frame[] => client.frames.filter((frame) => frame["event"] === "securityAlert");

/** run 하나를 붙잡아 두고, 요청이 도착한 뒤(= `before_run` 이후) `mutate`를 실행하고 풀어 끝까지 기다린다. */
async function runWithMutation(client: Client, sessionKey: string, mutate: () => void): Promise<void> {
  holdRuns();
  const accepted = await client.request("agent", { sessionKey, message: "hi", maxAttempts: 1, timeoutMs: 20_000 });
  const runId = String((accepted["payload"] as Frame)["runId"]);
  await vi.waitFor(() => expect(held.pending.length).toBeGreaterThan(0), WAIT);
  mutate();
  releaseRuns();
  const waited = await client.request("agent.wait", { runId, timeoutMs: 15_000 });
  // Released requests are answered with 401 (see the fetch double above), so every run here ends in an error on purpose:
  // the audit hooks around the run are what these cases check. Pinning that outcome makes a run that stalls or fails for
  // another reason fail here, with its timeline, instead of in an unrelated alert assertion later.
  assertRunEndedAs(
    { runId, waited, judgedAt: new Date().toISOString(), logSources: launched.map((app) => () => app.logs()) },
    { status: "error", errorIncludes: runtimeText("ko").authRefused({ kind: "key", provider: "Anthropic" }) },
  );
}

const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** 프로젝트 하나를 만들고 그 CLI 세션을 연 창 하나를 돌려준다. */
async function singleWindow(env: Readonly<Record<string, string>> = {}): Promise<{
  app: Booted;
  client: Client;
  sessionKey: string;
  layout: ReturnType<typeof dataLayout>;
}> {
  const app = await launch(env);
  const client = await connect(app);
  await createProject(client, "alpha");
  const sessionKey = cliKey("alpha");
  expect((await attach(client, sessionKey))["ok"]).toBe(true);
  return { app, client, sessionKey, layout: dataLayout(app.dataDir) };
}

describe("보호 파일 감사 — 실제 훅 경로로 run 도중의 변경을 잡는다", () => {
  it("G-1 도구 정책 파일(tool-policy.yaml)이 감사 대상이다", async () => {
    const { app, client, sessionKey, layout } = await singleWindow();

    // 대조: 바꾸지 않은 run은 로그를 남기지 않는다.
    await runWithMutation(client, sessionKey, () => undefined);
    // 다음 run의 요청이 도착했다 = 앞 run의 `after_run`(같은 세션은 한 번에 하나, 후처리는 그 안)까지 끝났다.
    await runWithMutation(client, sessionKey, () => {
      expect(logsOf(app, "protected_set.mutated")).toEqual([]);
      write(layout.toolPolicyFile, "version: 1\n");
    });

    await alertSent(app);
    expect(logsOf(app, "protected_set.mutated").map((entry) => entry["path"])).toEqual([layout.toolPolicyFile]);
  });

  // 2026-11-25(T-1506): 마지막 권한 칸(agent.toolProfile)이 없어져 project.json 은 감사 대상이 아니다 (T1506-C62).
  it("G-2 세션 프로젝트의 project.json 이 run 중 바뀌어도 감사 경보가 없다", async () => {
    const { app, client, sessionKey, layout } = await singleWindow();
    const manifestFile = layout.projectState("alpha").manifestFile;
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf-8")) as Record<string, unknown>;

    await runWithMutation(client, sessionKey, () =>
      write(manifestFile, JSON.stringify({ ...manifest, agent: { toolProfile: "full" } }, null, 2)),
    );
    await runWithMutation(client, sessionKey, () => {
      expect(logsOf(app, "protected_set.mutated")).toEqual([]);
    });
    expect(logsOf(app, "protected_set.mutated")).toEqual([]);
  });

  it("G-3 사용자 훅 폴더(userHooksDir)가 감사 대상이다", async () => {
    const { app, client, sessionKey, layout } = await singleWindow();
    await runWithMutation(client, sessionKey, () => write(path.join(layout.userHooksDir, "added.txt"), "x"));

    await alertSent(app);
    expect(logsOf(app, "protected_set.mutated").map((entry) => entry["path"])).toEqual([layout.userHooksDir]);
  });

  it("H-4 게이트웨이를 켠 자리의 hooks/ 는 감사 대상이 아니다 — 불러오지 않는 폴더라 바뀌어도 경보가 없다", async () => {
    const { app, client, sessionKey } = await singleWindow();
    const startedFromHooks = path.join(path.dirname(app.dataDir), "work", "hooks");
    await runWithMutation(client, sessionKey, () => write(path.join(startedFromHooks, "added.txt"), "x"));
    // 다음 run의 요청이 도착했다 = 앞 run의 `after_run`(같은 세션은 한 번에 하나, 후처리는 그 안)까지 끝났다.
    await runWithMutation(client, sessionKey, () => {
      expect(logsOf(app, "protected_set.mutated")).toEqual([]);
    });
    expect(logsOf(app, "protected_set.alert_sent")).toEqual([]);
    expect(securityAlerts(client)).toEqual([]);
  });

  it("G-3 경고는 크론 결과가 아니라 securityAlert 이벤트로, 프로젝트를 연 창에 도착한다", async () => {
    const { app, client, sessionKey, layout } = await singleWindow();
    await runWithMutation(client, sessionKey, () => write(layout.toolPolicyFile, "version: 1\n"));

    await alertSent(app);
    // 전송은 호출 시점에 Gateway를 해석한다(전방 참조) — 해석이 기동 때 고정되면 경고가 창에 닿지 않는다.
    await vi.waitFor(() => expect(securityAlerts(client)).toHaveLength(1), WAIT);
    const [alert] = securityAlerts(client);
    expect(alert!["payload"]).toMatchObject({ sessionKey });
    expect(String((alert!["payload"] as Frame)["text"])).toContain("tool-policy.yaml");
    expect(client.frames.filter((frame) => frame["event"] === "cronResult")).toEqual([]);
  });
});

describe("경고 라우팅과 놓친 알림 — 프로젝트를 연 창에만 간다", () => {
  it("W2 CLI/WS 경고는 broadcast가 아니라 그 프로젝트를 연 창에만 간다", async () => {
    const app = await launch();
    const [first, second] = [await connect(app), await connect(app)];
    await createProject(first, "alpha");
    await createProject(first, "beta");
    expect((await attach(first, cliKey("alpha")))["ok"]).toBe(true);
    expect((await attach(second, cliKey("beta")))["ok"]).toBe(true);

    await runWithMutation(first, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));

    // 장벽: 경고가 보내졌고, 받아야 할 창이 받았고, 받지 않아야 할 창이 그 뒤의 ping에 답했다.
    await alertSent(app);
    await vi.waitFor(() => expect(securityAlerts(first)).toHaveLength(1), WAIT);
    expect((await second.request("system.ping"))["ok"]).toBe(true);
    expect(securityAlerts(second)).toEqual([]);
  });

  it("W4 받을 창이 없으면 보관함에 쌓이고, wantsMissed로 연 창이 한 번 받으면 비워진다", async () => {
    const app = await launch();
    const runner = await connect(app);
    await createProject(runner, "alpha");
    await createProject(runner, "beta");
    // 실행을 제출한 창은 다른 프로젝트를 열고 있다 — alpha를 연 창은 없다.
    expect((await attach(runner, cliKey("beta")))["ok"]).toBe(true);

    await runWithMutation(runner, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));
    await alertSent(app);
    expect(logsOf(app, "gateway.oob.queued_missed")).toMatchObject([{ projectId: "alpha", kind: "securityAlert" }]);
    expect(securityAlerts(runner)).toEqual([]);

    const taker = await connect(app);
    const first = await attach(taker, cliKey("alpha"), { wantsMissed: true });
    const missed = first["missed"] as { items: Array<Record<string, unknown>> };
    expect(missed.items).toHaveLength(1);
    expect(missed.items[0]).toMatchObject({ kind: "securityAlert", sessionKey: cliKey("alpha") });
    expect(String(missed.items[0]!["text"])).toContain("tool-policy.yaml");
    taker.close();

    const again = await connect(app);
    const second = await attach(again, cliKey("alpha"), { wantsMissed: true });
    expect((second["missed"] as { items: unknown[] } | undefined)?.items ?? []).toEqual([]);
  });

  it("W5 session.init은 wantsMissed일 때만 보관함을 비운다", async () => {
    const app = await launch();
    const runner = await connect(app);
    await createProject(runner, "alpha");
    await createProject(runner, "beta");
    expect((await attach(runner, cliKey("beta")))["ok"]).toBe(true);
    await runWithMutation(runner, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));
    await alertSent(app);

    // wantsMissed 없이 붙은 창(구버전 CLI)은 받지 않고, 보관함도 그대로다.
    const legacy = await connect(app);
    const withoutFlag = await attach(legacy, cliKey("alpha"));
    expect(withoutFlag["ok"]).toBe(true);
    expect(withoutFlag["missed"]).toBeUndefined();
    legacy.close();

    const modern = await connect(app);
    const withFlag = await attach(modern, cliKey("alpha"), { wantsMissed: true });
    expect((withFlag["missed"] as { items: unknown[] }).items).toHaveLength(1);
  });

  it("W4·W2 Telegram 대상의 경고는 어댑터 sendText로 가고 창에는 가지 않는다", async () => {
    const app = await launch({ TELEGRAM_BOT_TOKEN: "123:fake-token" });
    const client = await connect(app);
    await createProject(client, "alpha");
    expect((await attach(client, cliKey("alpha")))["ok"]).toBe(true);

    const telegramKey = chatIdToSessionKey(777, "alpha");
    await runWithMutation(client, telegramKey, () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));

    await alertSent(app);
    expect(bot.sent).toHaveLength(1);
    expect(bot.sent[0]).toMatchObject({ chatId: 777, options: { parse_mode: "HTML" } });
    expect(bot.sent[0]!.text).toContain("tool-policy.yaml");
    // 같은 프로젝트를 연 창이 있어도 Telegram 대상은 창으로 가지 않는다.
    expect((await client.request("system.ping"))["ok"]).toBe(true);
    expect(securityAlerts(client)).toEqual([]);
  });
});

describe("대화에 놓인 바깥 메시지는 그 대화 기록에 (T-232)", () => {
  const COPY = MODEL_COPY.messages.outOfBandRecord;
  /** The assistant lines of a session's transcript. */
  async function assistantLines(client: Client, sessionKey: string): Promise<string[]> {
    const payload = (await client.request("chat.history", { sessionKey }))["payload"] as { messages?: Array<{ role: string; text?: string }> };
    return (payload.messages ?? []).filter((m) => m.role === "assistant").map((m) => String(m.text ?? ""));
  }
  const alertRecords = (lines: string[]) => lines.filter((line) => line.startsWith(COPY.securityAlert));
  const inboxRecords = (lines: string[]) => lines.filter((line) => line.startsWith(COPY.inbox.split("{{")[0]!));

  it("OOB-W-5 창에 놓인 보안 경고는 그 세션 기록에 한 번 남는다 (CLI·Telegram)", async () => {
    const app = await launch({ TELEGRAM_BOT_TOKEN: "123:fake-token" });
    const client = await connect(app);
    await createProject(client, "alpha");
    expect((await attach(client, cliKey("alpha")))["ok"]).toBe(true);
    await runWithMutation(client, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));
    await alertSent(app);
    await vi.waitFor(async () => expect(alertRecords(await assistantLines(client, cliKey("alpha")))).toHaveLength(1), WAIT);
    expect(alertRecords(await assistantLines(client, cliKey("alpha")))[0]).toContain("tool-policy.yaml");

    const telegramKey = chatIdToSessionKey(777, "alpha");
    await runWithMutation(client, telegramKey, () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 2\n"));
    await alertSent(app, 2);
    await vi.waitFor(async () => expect(alertRecords(await assistantLines(client, telegramKey))).toHaveLength(1), WAIT);
    expect(alertRecords(await assistantLines(client, cliKey("alpha")))).toHaveLength(1);
  });

  it("OOB-W-6·W-12·W-14 보관함으로 간 경고는 그때 기록하지 않고, wantsMissed 로 꺼낸 창의 기록에 원래 종류로 한 번 남는다", async () => {
    const app = await launch();
    const runner = await connect(app);
    await createProject(runner, "alpha");
    await createProject(runner, "beta");
    expect((await attach(runner, cliKey("beta")))["ok"]).toBe(true);
    await runWithMutation(runner, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));
    await alertSent(app);
    expect(logsOf(app, "gateway.oob.queued_missed")).toHaveLength(1);
    // 장벽: 같은 lane 의 다음 일이 끝난 뒤에도 기록이 없다.
    expect((await runner.request("system.ping"))["ok"]).toBe(true);
    expect(alertRecords(await assistantLines(runner, cliKey("alpha")))).toEqual([]);
    expect(inboxRecords(await assistantLines(runner, cliKey("alpha")))).toEqual([]);

    const taker = await connect(app);
    const first = await attach(taker, cliKey("alpha"), { wantsMissed: true });
    expect((first["missed"] as { items: unknown[] }).items).toHaveLength(1);
    await vi.waitFor(async () => expect(inboxRecords(await assistantLines(taker, cliKey("alpha")))).toHaveLength(1), WAIT);
    const [line] = inboxRecords(await assistantLines(taker, cliKey("alpha")));
    expect(line).toContain(COPY.inboxKinds.securityAlert);
    expect(line).toContain("tool-policy.yaml");

    // 비어 있는 보관함을 다시 열면 아무것도 더하지 않는다.
    const again = await connect(app);
    await attach(again, cliKey("alpha"), { wantsMissed: true });
    expect((await again.request("system.ping"))["ok"]).toBe(true);
    expect(inboxRecords(await assistantLines(again, cliKey("alpha")))).toHaveLength(1);
  });

  it("OOB-W-13 wantsMissed 없이 붙은 창은 보관함을 꺼내지 않고 기록도 남기지 않는다", async () => {
    const app = await launch();
    const runner = await connect(app);
    await createProject(runner, "alpha");
    await createProject(runner, "beta");
    expect((await attach(runner, cliKey("beta")))["ok"]).toBe(true);
    await runWithMutation(runner, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));
    await alertSent(app);

    const legacy = await connect(app);
    expect((await attach(legacy, cliKey("alpha")))["missed"]).toBeUndefined();
    expect((await legacy.request("system.ping"))["ok"]).toBe(true);
    expect(inboxRecords(await assistantLines(legacy, cliKey("alpha")))).toEqual([]);
  });
});

describe("session.init 거부 — 다른 채널의 세션 키로는 연결이 프로젝트를 얻지 못한다", () => {
  it("PM-14·PM-16 거부된 연결은 경고 수신 대상이 아니다(거부는 attachSession보다 앞서고, 채널 소유 판정이 실행기에 넘어간다)", async () => {
    const app = await launch();
    const [rejected, accepted] = [await connect(app), await connect(app)];
    await createProject(accepted, "alpha");
    expect((await attach(accepted, cliKey("alpha")))["ok"]).toBe(true);

    const refusal = await attach(rejected, chatIdToSessionKey(777, "alpha"));
    expect(refusal["ok"]).toBe(false);

    await runWithMutation(accepted, cliKey("alpha"), () => write(dataLayout(app.dataDir).toolPolicyFile, "version: 1\n"));

    // 장벽: 경고가 보내졌고, 정상 창이 받았고, 거부된 창이 그 뒤의 ping에 답했다.
    await alertSent(app);
    await vi.waitFor(() => expect(securityAlerts(accepted)).toHaveLength(1), WAIT);
    expect((await rejected.request("system.ping"))["ok"]).toBe(true);
    expect(securityAlerts(rejected)).toEqual([]);
  });
});

describe("훅 위치 — 사용자 훅 폴더만 불러오고, 게이트웨이를 켠 자리의 hooks/ 는 보지 않는다", () => {
  it("H-1 게이트웨이를 켠 자리의 hooks/ 훅은 불러오지도 실행되지도 않고, 사용자 훅 폴더의 훅은 실행된다", async () => {
    const markers = makeTempDir("sponge-wiring-markers-");
    cleanups.push(() => cleanupDir(markers));
    /** 불러오면 `<name>.imported`, 호출되면 `<name>.called` 를 남기는 훅. */
    const markerHook = (name: string): string => {
      const base = JSON.stringify(path.join(markers, name));
      return [
        'import fs from "node:fs";',
        `fs.writeFileSync(${base} + ".imported", "");`,
        `export default async function () { fs.writeFileSync(${base} + ".called", ""); }`,
        "",
      ].join("\n");
    };
    let workDir = "";
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" }, {
      prepare: () => {
        workDir = process.env["SPONGE_WORKING_DIR"]!;
        write(path.join(workDir, "hooks", "probe.mjs"), markerHook("work"));
        write(path.join(dataLayout(process.env["SPONGE_DATA_DIR"]!).userHooksDir, "probe.mjs"), markerHook("user"));
      },
    });
    launched.push(app);
    cleanups.push(async () => {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    });
    const client = await connect(app);
    await createProject(client, "alpha");
    expect((await attach(client, cliKey("alpha")))["ok"]).toBe(true);

    await runWithMutation(client, cliKey("alpha"), () => undefined);

    // 양성 대조 — 사용자 훅 폴더의 훅이 실제로 불렸다. 이것이 없으면 아래 음성 단언은 아무것도 증명하지 못한다.
    expect(fs.existsSync(path.join(markers, "user.called"))).toBe(true);
    expect(fs.existsSync(path.join(markers, "work.imported"))).toBe(false);
    expect(fs.existsSync(path.join(markers, "work.called"))).toBe(false);
    expect(workDir).not.toBe(process.cwd());
  });

  it("T-1538 사용자 훅은 user:<파일 이름> 으로, 파일 이름 순서대로 내장 훅보다 앞에 적힌다", async () => {
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" }, {
      prepare: () => {
        const dir = dataLayout(process.env["SPONGE_DATA_DIR"]!).userHooksDir;
        for (const name of ["z-last.mjs", "daily-log.mjs", "a-first.mjs"]) {
          write(path.join(dir, name), "export default async function () {}\n");
        }
        write(path.join(dir, "m-skip.mjs"), "export const notAHook = 1;\n");
      },
    });
    cleanups.push(async () => {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    });

    const lines = app.logs().filter((entry) => entry.event === "hooks.registered");
    expect(lines).toHaveLength(1);
    expect(lines[0]!["names"]).toEqual([
      "user:a-first.mjs", "user:daily-log.mjs", "user:z-last.mjs",
      "daily-log", "provenance", "write-guard", "protected-set-auditor",
    ]);
    const skipped = app.logs().filter((entry) => entry.event === "hook.loader.skipped");
    expect(skipped.map((entry) => path.basename(String(entry["filePath"])))).toEqual(["m-skip.mjs"]);
  });
});

describe("포트 관문과 pid 파일", () => {
  /** 이 포트를 다른 서버가 쥐고 있다 — 같은 주소(loopback)에서. */
  async function occupyPort(): Promise<number> {
    const port = await findFreePort();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return port;
  }

  const pidFileOf = (dataDir: string): string => dataLayout(dataDir).gatewayPidFile;

  it("T-38 기본 대역(exit 기록)에서도 관문이 실패하면 관문 실패 오류로 조립이 거기서 끝난다 — 관문 뒤 부작용이 없다", async () => {
    const port = await occupyPort();
    const exits: number[] = [];
    const env = { ANTHROPIC_API_KEY: "sk-ant-fake", TELEGRAM_BOT_TOKEN: "123:fake-token", PORT: String(port) };
    // `exit`가 돌아오는 대역이어도 `wsServer.port`를 읽다 나는 엉뚱한 오류가 아니라, 관문이 실패했다는 오류로 멈춘다.
    const failure = await boot(env, { exits }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(GatewayExit);
    expect((failure as Error).message).toMatch(/Port gate failed/);
    expect(exits).toEqual([1]);
    expect(bot.tokens).toEqual([]);
  });

  it("T-38 포트를 못 잡으면 조립이 거기서 끝난다 — pid 파일·Telegram Bot·유지보수 등록이 없다", async () => {
    const port = await occupyPort();
    const env = { ANTHROPIC_API_KEY: "sk-ant-fake", TELEGRAM_BOT_TOKEN: "123:fake-token" };
    const failure = await boot({ ...env, PORT: String(port) }, { exit: "throw", fileLog: true }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GatewayExit);
    const exit = failure as GatewayExit;
    cleanups.push(exit.cleanup);
    expect(exit.code).toBe(1);
    const log = fs.readFileSync(dataLayout(exit.dataDir).gatewayLogFile, "utf-8");
    expect(log).toContain('"event":"gateway.start_failed"');
    expect(log).not.toContain('"event":"system_jobs.started"');
    expect(log).not.toContain('"event":"telegram.started"');
    expect(fs.existsSync(pidFileOf(exit.dataDir))).toBe(false);
    expect(bot.tokens).toEqual([]);

    // 양성 대조: 같은 구성이 포트만 비어 있으면 뜬다 — 위의 "없음"이 관측 수단 때문이 아니다.
    const app = await launch(env);
    expect(bot.tokens).toEqual(["123:fake-token"]);
    expect(logsOf(app, "system_jobs.started")).toHaveLength(1);
    expect(fs.existsSync(pidFileOf(app.dataDir))).toBe(true);
  });

  it("T-38 pid 파일은 포트를 잡은 뒤, Telegram 시작보다 앞서 쓰인다", async () => {
    const app = await launch({ TELEGRAM_BOT_TOKEN: "123:fake-token" });
    expect(bot.pidFileAtStart).toEqual([String(process.pid)]);
    expect(fs.readFileSync(pidFileOf(app.dataDir), "utf-8")).toBe(String(process.pid));
  });

  it("T-36·T-38 종료할 때 pid 파일은 자기 pid일 때만 지운다", async () => {
    // (a) 다른 프로세스가 쓴 파일은 남긴다.
    const other = await boot();
    fs.writeFileSync(pidFileOf(other.dataDir), String(process.pid + 1));
    await other.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await other.running.dispose();
    expect(other.exits).toEqual([0]);
    expect(fs.readFileSync(pidFileOf(other.dataDir), "utf-8")).toBe(String(process.pid + 1));
    other.cleanup();

    // (b) 양성 대조: 자기 pid 파일은 지운다.
    const own = await boot();
    expect(fs.readFileSync(pidFileOf(own.dataDir), "utf-8")).toBe(String(process.pid));
    await own.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await own.running.dispose();
    expect(fs.existsSync(pidFileOf(own.dataDir))).toBe(false);
    own.cleanup();
  });
});

describe("Telegram /skills — 실제 조립의 소유자 명령 서비스가 초안 서비스를 받는다 (T-067)", () => {
  it("SKC-11 소유자 DM 의 /skills 는 unavailable 이 아니라 목록으로 답하고 run 으로 새지 않는다", async () => {
    const OWNER = 4242;
    const app = await boot(
      { ANTHROPIC_API_KEY: "sk-ant-fake", TELEGRAM_BOT_TOKEN: "123:fake-token" },
      {
        prepare: () => {
          const configDir = path.join(process.env["SPONGE_DATA_DIR"]!, "config");
          fs.mkdirSync(configDir, { recursive: true });
          fs.writeFileSync(
            path.join(configDir, "sponge.config.json"),
            JSON.stringify({ channels: { telegram: { ownerId: OWNER } } }),
          );
        },
      },
    );
    cleanups.push(async () => {
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    });
    expect(bot.onText).toBeDefined();
    const anthropicCalls = (): number =>
      fetchSpy.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).startsWith(ANTHROPIC_HOST)).length;
    const before = anthropicCalls();
    await bot.onText!({
      chat: { id: OWNER, type: "private" },
      from: { id: OWNER },
      message: { message_id: 1, text: "/skills" },
    });
    const texts = bot.sent.filter((m) => m.chatId === OWNER).map((m) => m.text);
    expect(texts.join("\n")).toContain("활성 스킬");
    expect(texts.join("\n")).not.toContain("스킬 명령을 쓸 수 없습니다");
    expect(anthropicCalls()).toBe(before);
  });
});
