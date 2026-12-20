/**
 * Gateway 기동 — 키·Telegram·claudecode가 붙은 구성의 **실제 조립**.
 *
 * `gateway-boot.e2e.test.ts`는 키·토큰·플래그를 모두 지운 구성만 띄운다. 그 구성에서 건너뛰는 조립 갈래
 * (provider 등록, Telegram 어댑터 생성·등록, claudecode 실행기와 MCP 배선)가 여기서 실행된다.
 *
 * 갈래마다 "조립이 실행됐다"를 **run이 실행기에 닿는가**·**Bot이 만들어졌는가**·**채널이 등록됐는가**로 본다.
 * `models.list`는 환경 플래그에서 나오고 라우터와 무관해서, 라우터에 경로가 빠져도 그대로라 증거가 못 된다.
 *
 * 대역: 외부 호출은 실제로 나가지 않는다. 전역 `fetch`는 Anthropic 호스트 요청을 401로 받고, grammy `Bot`은 대체되며,
 * claudecode는 `PATH`를 빈 폴더로 바꿔 실제 `claude`가 실행되지 않게 한다.
 * 닿지 않는 것(Telegram 실제 연결, claudecode 실제 실행, 실제 LLM 응답)은 통합 TC의 몫이다.
 *
 * **허용 목록(관측 수단을 만들지 않은 배선)**: `telegramBound`, 크론 결과의 배달 대상(`assembly/out-of-band.ts`의
 * `channels.get("telegram")`), claudecode의 MCP 엔드포인트·세션 토큰 배선. 값이 어디로 넘어갔는지 밖에서 볼 길이 없거나
 * (앞의 둘) claudecode가 spawn 전에 끝나서(뒤의 하나) 조립 순서를 틀려도 이 테스트가 잡지 못한다. 읽기 전용 접근자를
 * `src/`에 더하는 비용이 갈래 하나를 지키는 값에 못 미친다고 사용자가 정했다(2026-10-21) — Telegram·claudecode 통합 TC
 * (claudecode MCP 왕복은 TC-CC-04, 크론 결과 배달은 tc-cron 의 배달 TC)로 확인한다.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  boot,
  canConnect,
  connectClient,
  type Booted,
  type Frame,
} from "../helpers/gateway-boot.js";
import { runtimeText } from "../../src/app/agent/runtime-text.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { cleanupDir, makeTempDir } from "../helpers/temp-dir.js";

const bot = vi.hoisted(() => ({ tokens: [] as string[], started: 0, stopped: 0 }));
vi.mock("grammy", () => ({
  Bot: vi.fn().mockImplementation(function (token: string) {
    bot.tokens.push(token);
    return {
      callbackQuery: vi.fn(),
      on: vi.fn(),
      command: vi.fn(),
      use: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(async () => void (bot.started += 1)),
      stop: vi.fn(async () => void (bot.stopped += 1)),
      api: { config: { use: vi.fn() } },
    };
  }),
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const keyboard = { text: () => keyboard, row: () => keyboard };
    return keyboard;
  }),
}));

const ANTHROPIC_HOST = "https://api.anthropic.com/";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const RUN_TIMEOUT = { timeout: 20_000 };

/** 이 파일의 `fetch` 대역이 받은 비-loopback 요청. Anthropic 호스트는 401로 답하고 나머지는 기록만 한다. */
const outbound: string[] = [];
let fetchSpy: MockInstance<typeof fetch>;

beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    outbound.push(url);
    return new Response(
      JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  });
});
afterAll(() => fetchSpy.mockRestore());

const anthropicCalls = (): string[] => outbound.filter((url) => url.startsWith(ANTHROPIC_HOST));
const otherCalls = (): string[] => outbound.filter((url) => !url.startsWith(ANTHROPIC_HOST));
const eventsOf = (app: Booted): string[] => app.logs().map((entry) => entry.event);
const errorLogs = (app: Booted): string[] =>
  app.logs().filter((entry) => entry.level === "error").map((entry) => entry.event);

type Client = Awaited<ReturnType<typeof connectClient>>;

/** CLI 기본 세션을 붙이고(프로젝트 폴더가 이때 만들어진다) 그 키를 돌려준다. */
async function attach(client: Client): Promise<string> {
  const attached = await client.request("session.init", { cwd: "/tmp" });
  return String((attached["payload"] as Frame)["sessionKey"]);
}

/** run 하나를 돌리고 끝난 결과를 돌려준다. 실패 사유는 `error`에 있다. */
async function runOnce(client: Client, sessionKey: string): Promise<Frame> {
  const accepted = await client.request("agent", { sessionKey, message: "hi", maxAttempts: 1, timeoutMs: 15_000 });
  const runId = (accepted["payload"] as Frame)["runId"];
  const waited = await client.request("agent.wait", { runId, timeoutMs: 15_000 });
  return waited["payload"] as Frame;
}

async function closeDown(app: Booted, client?: Client): Promise<void> {
  client?.close();
  await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
  await app.running.dispose();
  app.cleanup();
}

describe("키 갈래 — ANTHROPIC_API_KEY가 있으면 provider가 등록된다", () => {
  let app: Booted;
  let client: Client;

  beforeAll(async () => {
    outbound.length = 0;
    bot.tokens.length = 0;
    app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" });
    client = await connectClient(app.port);
  });
  afterAll(() => closeDown(app, client));

  // 기동 직후의 신호는 run보다 먼저 본다 — run이 실패하면 error 로그가 남는다.
  it("키 없음 경고 없이 오류 없이 뜨고, 기본 프로필이 정해진다", async () => {
    expect(app.stderr.join("")).not.toContain("API 키가 없습니다");
    expect(app.stderr.join("")).not.toContain("No API keys found");
    expect(errorLogs(app)).toEqual([]);
    expect(app.exits).toEqual([]);
    // 기본 프로필이 없으면 압축 배선이 꺼진다 — 키가 있으면 그 줄이 없어야 한다.
    expect(eventsOf(app)).not.toContain("compaction.disabled.no-default-profile");
    // 증류·구조 점검은 기본 프로필이 있을 때만 시스템 작업 큐에 등록된다(없으면 `system_jobs.model_jobs_unavailable`).
    expect(eventsOf(app).filter((event) => event === "system_jobs.started")).toHaveLength(1);
    expect(eventsOf(app)).not.toContain("system_jobs.model_jobs_unavailable");
    const models = ((await client.request("models.list"))["payload"] as { models: Array<Record<string, unknown>> }).models;
    expect(models.some((model) => model["provider"] === "anthropic")).toBe(true);
    expect(models.filter((model) => model["isDefault"] === true)).toHaveLength(1);
  });

  it("run이 라우터의 anthropic 실행기까지 닿는다", RUN_TIMEOUT, async () => {
    const result = await runOnce(client, await attach(client));
    expect(result["status"]).toBe("error");
    // 경로가 빠지면 라우터가 `No executor registered for provider`를 던진다.
    expect(String(result["error"])).not.toContain("No executor registered for provider");
    // 실행기가 실제로 요청을 보냈고 대역의 인증 실패(401)가 할 일 안내로 돌아왔다. 응답 원문은 로그에만 남는다.
    expect(String(result["error"])).toContain(runtimeText("ko").authRefused({ kind: "key", provider: "Anthropic" }));
    expect(String(result["error"])).not.toContain("authentication_error");
    expect(anthropicCalls()).toContain(`${ANTHROPIC_HOST}v1/messages`);
    expect(otherCalls()).toEqual([]);
  });

  it("다른 갈래는 새지 않는다 — Telegram Bot은 만들어지지 않는다", () => {
    expect(bot.tokens).toEqual([]);
  });
});

const OPENAI_HOST = "https://api.openai.com/";
const GOOGLE_HOST = "https://generativelanguage.googleapis.com/";

// Anthropic 갈래와 같은 모양 — 키 하나만 있는 구성에서 그 provider의 실행기가 라우터에 등록되고 run이 거기까지 닿는다.
const KEY_BRANCHES: ReadonlyArray<{ name: string; env: Record<string, string>; host: string; provider: string; displayName: string }> = [
  { name: "OpenAI", env: { OPENAI_API_KEY: "sk-fake0123456789012345678901" }, host: OPENAI_HOST, provider: "openai", displayName: "OpenAI" },
  { name: "Google", env: { GOOGLE_API_KEY: "AIzaFake0123456789012345678901234567" }, host: GOOGLE_HOST, provider: "google", displayName: "Google Gemini" },
];

describe.each(KEY_BRANCHES)("키 갈래 — $name 키만 있으면 그 provider가 등록된다", ({ env, host, provider, displayName }) => {
  let app: Booted;
  let client: Client;

  beforeAll(async () => {
    outbound.length = 0;
    bot.tokens.length = 0;
    app = await boot(env);
    client = await connectClient(app.port);
  });
  afterAll(() => closeDown(app, client));

  it("키 없음 경고 없이 오류 없이 뜨고, 기본 프로필이 정해진다", async () => {
    expect(app.stderr.join("")).not.toContain("API 키가 없습니다");
    expect(app.stderr.join("")).not.toContain("No API keys found");
    expect(errorLogs(app)).toEqual([]);
    expect(app.exits).toEqual([]);
    expect(eventsOf(app)).not.toContain("compaction.disabled.no-default-profile");
    const models = ((await client.request("models.list"))["payload"] as { models: Array<Record<string, unknown>> }).models;
    expect(models.some((model) => model["provider"] === provider)).toBe(true);
    expect(models.filter((model) => model["isDefault"] === true)).toHaveLength(1);
  });

  it("run이 라우터의 해당 실행기까지 닿는다", RUN_TIMEOUT, async () => {
    outbound.length = 0;
    const result = await runOnce(client, await attach(client));
    expect(result["status"]).toBe("error");
    expect(String(result["error"])).not.toContain("No executor registered for provider");
    expect(String(result["error"])).toContain(runtimeText("ko").authRefused({ kind: "key", provider: displayName }));
    // 이 provider의 호스트로만 요청이 나갔다 — 다른 갈래는 새지 않는다.
    expect(outbound.length).toBeGreaterThan(0);
    expect(outbound.every((url) => url.startsWith(host))).toBe(true);
  });

  it("다른 갈래는 새지 않는다 — Telegram Bot은 만들어지지 않는다", () => {
    expect(bot.tokens).toEqual([]);
  });
});

describe("Telegram 갈래 — 토큰이 있으면 어댑터가 만들어져 채널로 등록된다", () => {
  let app: Booted;
  let client: Client;

  beforeAll(async () => {
    outbound.length = 0;
    bot.tokens.length = 0;
    bot.started = 0;
    app = await boot({ TELEGRAM_BOT_TOKEN: "123:fake-token" });
    client = await connectClient(app.port);
  });
  afterAll(() => closeDown(app, client));

  it("넣은 토큰으로 Bot이 한 번 만들어지고 폴링이 시작된다", () => {
    expect(bot.tokens).toEqual(["123:fake-token"]);
    expect(bot.started).toBe(1);
    const events = eventsOf(app);
    expect(events.filter((event) => event === "telegram.polling.start")).toHaveLength(1);
    expect(events.filter((event) => event === "telegram.started")).toHaveLength(1);
    expect(events.filter((event) => event === "gateway.started")).toHaveLength(1);
    // 설정 파일이 없으면 owner가 없다는 안내가 남는다 — 어댑터 조립이 설정을 읽은 흔적이다.
    expect(events.filter((event) => event === "telegram.admission.owner_unset")).toHaveLength(1);
    expect(errorLogs(app)).toEqual([]);
    expect(outbound).toEqual([]);
    // 키가 없으면 기본 프로필이 없어 증류·구조 점검은 등록되지 않는다 — Telegram 토큰이 그것을 바꾸지 않는다.
    expect(events).toContain("system_jobs.model_jobs_unavailable");
  });

  it("채널이 등록돼 Gateway 상주 사유로 보인다", async () => {
    await attach(client);
    const status = (await client.request("status"))["payload"] as { keepAlive?: Array<{ kind: string }> };
    expect(status.keepAlive).toEqual([{ kind: "telegram" }]);
  });

  it("다른 갈래는 새지 않는다 — provider 요청이 나가지 않는다", () => {
    expect(anthropicCalls()).toEqual([]);
  });
});

describe("T-1631 Telegram 갈래 — 설정 파일의 enabled 생략 botToken 만으로 켜진다", () => {
  const writeTelegram = (telegram: Record<string, unknown>) => (): void => {
    fs.mkdirSync(path.dirname(getDefaultConfigPath()), { recursive: true });
    fs.writeFileSync(getDefaultConfigPath(), JSON.stringify({ channels: { telegram } }), "utf-8");
  };

  it("GB-1 env 토큰 없이 { botToken } 만으로 Bot 이 그 토큰으로 만들어지고 채널이 상주 사유가 된다", async () => {
    bot.tokens.length = 0;
    bot.started = 0;
    const app = await boot({}, { prepare: writeTelegram({ botToken: "123:cfg-token" }) });
    const client = await connectClient(app.port);
    try {
      expect(bot.tokens).toEqual(["123:cfg-token"]);
      expect(bot.started).toBe(1);
      expect(eventsOf(app).filter((event) => event === "telegram.polling.start")).toHaveLength(1);
      await attach(client);
      const status = (await client.request("status"))["payload"] as { keepAlive?: Array<{ kind: string }> };
      expect(status.keepAlive).toEqual([{ kind: "telegram" }]);
    } finally {
      await closeDown(app, client);
    }
  });

  it("GB-2 enabled:false + 토큰이면 env 토큰이 있어도 Bot 이 없고 채널이 상주 사유가 아니다", async () => {
    bot.tokens.length = 0;
    const app = await boot(
      { TELEGRAM_BOT_TOKEN: "123:env-token" },
      { prepare: writeTelegram({ enabled: false, botToken: "123:cfg-token" }) },
    );
    const client = await connectClient(app.port);
    try {
      expect(bot.tokens).toEqual([]);
      await attach(client);
      const status = (await client.request("status"))["payload"] as { keepAlive?: Array<{ kind: string }> };
      expect(status.keepAlive).toEqual([]);
    } finally {
      await closeDown(app, client);
    }
  });
});

describe("Telegram 구성의 종료", () => {
  let app: Booted;

  beforeAll(async () => {
    bot.stopped = 0;
    app = await boot({ TELEGRAM_BOT_TOKEN: "123:fake-token" });
    expect(await canConnect(app.port)).toBe(true);
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
  });
  afterAll(() => app.cleanup());

  it("종료 코드 0으로 끝나고 pid 파일이 없고 포트가 닫힌다", async () => {
    expect(app.exits).toEqual([0]);
    expect(fs.existsSync(path.join(app.dataDir, "run", "gateway.pid"))).toBe(false);
    expect(await canConnect(app.port)).toBe(false);
  });

  it("종료 때 Telegram 어댑터를 멈춘다", () => {
    expect(bot.stopped).toBe(1);
  });
});

describe("claudecode 갈래 — CLAUDE_CODE_PROVIDER=1이면 claudecode 실행기가 등록된다", () => {
  let app: Booted;
  let client: Client;
  let emptyBin: string;

  beforeAll(async () => {
    outbound.length = 0;
    bot.tokens.length = 0;
    emptyBin = makeTempDir("sponge-empty-path-");
    app = await boot({ CLAUDE_CODE_PROVIDER: "1" });
    client = await connectClient(app.port);
  });
  afterAll(async () => {
    await closeDown(app, client);
    cleanupDir(emptyBin);
  });

  it("오류 없이 뜨고, 기본 프로필이 claudecode 모델이다", async () => {
    // claudecode도 등록된 provider다 — 키가 없어도 "provider 없음" 경고는 나가지 않는다.
    expect(app.stderr.join("")).not.toContain("API 키가 없습니다");
    expect(app.stderr.join("")).not.toContain("No API keys found");
    expect(errorLogs(app)).toEqual([]);
    expect(app.exits).toEqual([]);
    const models = ((await client.request("models.list"))["payload"] as { models: Array<Record<string, unknown>> }).models;
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((model) => model["provider"] === "claudecode")).toBe(true);
    expect(models.filter((model) => model["isDefault"] === true)).toHaveLength(1);
    expect(eventsOf(app).filter((event) => event === "system_jobs.started")).toHaveLength(1);
    expect(eventsOf(app)).not.toContain("system_jobs.model_jobs_unavailable");
  });

  it("run이 라우터의 claudecode 실행기까지 닿는다 — 실제 claude는 실행되지 않는다", RUN_TIMEOUT, async () => {
    const sessionKey = await attach(client);
    // `claude`는 spawn 때 PATH로 찾는다 — 이 케이스 안에서만 비운다(테스트마다 되돌려지는 환경 변수라 기동 때가 아니다).
    vi.stubEnv("PATH", emptyBin);
    const result = await runOnce(client, sessionKey);
    expect(result["status"]).toBe("error");
    expect(String(result["error"])).not.toContain("No executor registered for provider");
    expect(String(result["error"])).toContain("claude CLI를 찾을 수 없습니다");
  });

  it("다른 갈래는 새지 않는다 — Bot도 provider 요청도 없다", () => {
    expect(bot.tokens).toEqual([]);
    expect(outbound).toEqual([]);
  });
});

/** 닫혀 있는 loopback 포트의 /v1 주소 — 서버가 꺼진 로컬 모델 서버를 흉내 낸다. */
async function closedPortUrl(): Promise<string> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return `http://127.0.0.1:${String(port)}/v1`;
}

describe("로컬 모델 서버 갈래 — ollama 만 켜고 서버가 꺼져 있어도 기동한다 (T-138 L21)", () => {
  let app: Booted;
  let client: Client;

  beforeAll(async () => {
    outbound.length = 0;
    bot.tokens.length = 0;
    const baseUrl = await closedPortUrl();
    app = await boot({}, {
      prepare: () => {
        const configPath = getDefaultConfigPath();
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ providers: { ollama: { enabled: true, baseUrl } } }));
      },
    });
    client = await connectClient(app.port);
  });
  afterAll(() => closeDown(app, client));

  it("T-138 L21 기동이 끝나고(handshake 성공) 프로세스가 종료되지 않으며 오류 로그가 없다", async () => {
    expect(app.stderr.join("")).not.toContain("API 키가 없습니다");
    expect(app.stderr.join("")).not.toContain("No API keys found");
    expect(app.exits).toEqual([]);
    expect(errorLogs(app)).toEqual([]);
    expect(await canConnect(app.port)).toBe(true);
    // The server is off, so the live listing is empty — and the RPC still answers.
    const models = ((await client.request("models.list"))["payload"] as { models: Array<Record<string, unknown>> }).models;
    expect(models.filter((model) => model["provider"] === "ollama")).toEqual([]);
    expect(outbound).toEqual([]);
  });
});

describe("로컬 모델 서버 갈래 — 켜진 ollama 는 라우터에 등록돼 있다 (T-138 L21)", () => {
  it("T-138 L21 ollama 로 보낸 run 은 '등록 안 됨'이 아니라 연결 실패나 모델 필요 오류로 끝난다", RUN_TIMEOUT, async () => {
    const baseUrl = await closedPortUrl();
    const app = await boot({}, {
      prepare: () => {
        const configPath = getDefaultConfigPath();
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ providers: { ollama: { enabled: true, baseUrl } } }));
      },
    });
    const client = await connectClient(app.port);
    try {
      const result = await runOnce(client, await attach(client));
      expect(result["status"]).toBe("error");
      expect(String(result["error"])).not.toContain("No executor registered for provider");
    } finally {
      await closeDown(app, client);
    }
  });
});
