/**
 * Gateway 기동 — 손상된 설정이면 뜨지 않는다(T-1238).
 *
 * 손상된 설정을 `{}` 로 읽으면 `providers.<id>.enabled: false`·`channels.telegram.enabled: false` 를 못 봐서, env 에 키·토큰만
 * 있으면 꺼 둔 provider·Telegram 이 켜진다. 이 파일은 실제 조립(`startGateway`)으로 그 갈래가 닫혔는지 본다:
 * 거부 → exit 78(설정 오류 — 서비스 정의가 되살리지 않는다, T-1265), Bot 미생성, provider 요청 없음, 포트·pid 파일 없음. 대조는 같은 env 에 정상 설정의 `enabled: false`.
 * 상시 모드(OS 서비스)의 재기동 반복은 통합 TC(TC-DAEMON-62)의 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { boot, canConnect, connectClient, findFreePort, GatewayExit } from "../helpers/gateway-boot.js";
import { ConfigCorruptStartupError } from "../../src/entrypoints/gateway/assembly/foundation.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { getDefaultToolPolicyConfigPath } from "../../src/platform/config/security-config-paths.js";
import { P_EXT, UNREADABLE_PATTERN_MARK } from "../helpers/unreadable-tool-patterns.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import type { LogEntry } from "../../src/platform/observability/structured-logger.js";

const bot = vi.hoisted(() => ({ tokens: [] as string[] }));
vi.mock("grammy", () => ({
  Bot: vi.fn().mockImplementation(function (token: string) {
    bot.tokens.push(token);
    return {
      callbackQuery: vi.fn(),
      on: vi.fn(),
      command: vi.fn(),
      use: vi.fn(),
      catch: vi.fn(),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      api: { config: { use: vi.fn() } },
    };
  }),
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const keyboard = { text: () => keyboard, row: () => keyboard };
    return keyboard;
  }),
}));

const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const outbound: string[] = [];
let fetchSpy: MockInstance<typeof fetch>;

beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    outbound.push(url);
    return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
  });
});
afterAll(() => fetchSpy.mockRestore());

const KEYS = { ANTHROPIC_API_KEY: "sk-ant-fake", TELEGRAM_BOT_TOKEN: "123:fake-token" };

const writeConfig = (text: string) => (): void => {
  fs.mkdirSync(path.dirname(getDefaultConfigPath()), { recursive: true });
  fs.writeFileSync(getDefaultConfigPath(), text, "utf-8");
};

const readGatewayLog = (dataDir: string): LogEntry[] =>
  fs
    .readFileSync(dataLayout(dataDir).gatewayLogFile, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LogEntry);

describe("손상된 설정 + env 키·토큰 — Gateway 가 뜨지 않는다", () => {
  it("CS-20 exit 78 로 거부하고 provider·Telegram·포트가 열리지 않는다", async () => {
    bot.tokens.length = 0;
    outbound.length = 0;
    const port = await findFreePort();
    const exits: number[] = [];
    const failure = await boot({ ...KEYS, PORT: String(port) }, { exits, prepare: writeConfig("{") }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ConfigCorruptStartupError);
    expect(exits).toEqual([78]);
    expect(bot.tokens).toEqual([]);
    expect(outbound).toEqual([]);
    expect(await canConnect(port)).toBe(false);
  });

  it("CS-22 exit 가 돌아오지 않는 대역이면 GatewayExit(78) — gateway.log 에 거부 1건, env 로그·pid 파일 없음", async () => {
    const failure = await boot(KEYS, { exit: "throw", fileLog: true, prepare: writeConfig("{") }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GatewayExit);
    const exit = failure as GatewayExit;
    try {
      expect(exit.code).toBe(78);
      const logs = readGatewayLog(exit.dataDir);
      expect(logs.filter((entry) => entry.event === "config.corrupt_refused")).toEqual([
        expect.objectContaining({ level: "error" }),
      ]);
      expect(logs.filter((entry) => entry.event.startsWith("env."))).toHaveLength(0);
      expect(fs.existsSync(dataLayout(exit.dataDir).gatewayPidFile)).toBe(false);
    } finally {
      exit.cleanup();
    }
  });

  it("CS-21 대조: 정상 설정의 enabled:false 면 같은 env 로도 뜨고 anthropic·Telegram 은 꺼져 있다", async () => {
    bot.tokens.length = 0;
    const app = await boot(KEYS, {
      prepare: writeConfig(
        JSON.stringify({ providers: { anthropic: { enabled: false } }, channels: { telegram: { enabled: false } } }),
      ),
    });
    try {
      const client = await connectClient(app.port);
      expect(client.hello["ok"]).toBe(true);
      client.close();
      expect(bot.tokens).toEqual([]);
      expect(app.logs().filter((entry) => entry.event === "env.provider_disabled_by_config")).toEqual([
        expect.objectContaining({ providers: ["anthropic"] }),
      ]);
      expect(app.exits).toEqual([]);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("더 새 빌드가 쓴 설정 — 아는 칸으로 뜨고 파일을 고치지 않는다 (T-1615)", () => {
  it("T-1615 GB1 version 2 설정으로 뜨고 아는 칸(enabled:false)이 적용되며 파일 바이트가 그대로다", async () => {
    bot.tokens.length = 0;
    const text = JSON.stringify({
      version: 2,
      newField: { from: "newer" },
      providers: { anthropic: { enabled: false } },
      channels: { cli: { enabled: true }, telegram: { enabled: false } },
    });
    const app = await boot(KEYS, { prepare: writeConfig(text) });
    try {
      const client = await connectClient(app.port);
      expect(client.hello["ok"]).toBe(true);
      client.close();
      expect(app.exits).toEqual([]);
      expect(bot.tokens).toEqual([]);
      expect(app.logs().filter((entry) => entry.event === "env.provider_disabled_by_config")).toEqual([
        expect.objectContaining({ providers: ["anthropic"] }),
      ]);
      expect(app.logs().filter((entry) => entry.event === "persisted.newer_format")).toEqual([
        expect.objectContaining({ files: ["sponge.config.json"] }),
      ]);
      await app.running.dispose();
      expect(fs.readFileSync(getDefaultConfigPath(), "utf-8")).toBe(text);
      expect(fs.readdirSync(path.dirname(getDefaultConfigPath())).filter((n) => n.includes(".corrupt-"))).toEqual([]);
    } finally {
      app.cleanup();
    }
  });
});

describe("status 의 newerFormatFiles — 실제 Gateway (T-1760)", () => {
  it("T-1760 E2E-1 설정·상태 파일이 더 새 판이면 WS status 에 실리고, 되돌리면 없어진다. 기동 로그는 한 건 그대로다", async () => {
    const config = (version: number): string =>
      JSON.stringify({ version, channels: { cli: { enabled: true }, telegram: { enabled: false } } });
    const app = await boot({}, { prepare: writeConfig(config(2)) });
    try {
      const client = await connectClient(app.port);
      const statusFiles = async (): Promise<unknown> => {
        const response = await client.request("status");
        expect(response["ok"]).toBe(true);
        return (response["payload"] as Record<string, unknown>)["newerFormatFiles"];
      };
      const configPath = getDefaultConfigPath();
      expect(await statusFiles()).toEqual([{ path: configPath, kind: "version" }]);

      writeConfig(config(1))();
      expect(await statusFiles()).toBeUndefined();

      const cron = dataLayout(app.dataDir).projectState("t1760").cronFile;
      fs.mkdirSync(path.dirname(cron), { recursive: true });
      fs.writeFileSync(cron, JSON.stringify({ version: 9, jobs: [] }));
      expect(await statusFiles()).toEqual([{ path: cron, kind: "version" }]);

      fs.writeFileSync(cron, JSON.stringify({ version: 2, jobs: [] }));
      expect(await statusFiles()).toBeUndefined();
      client.close();
      expect(app.logs().filter((entry) => entry.event === "persisted.newer_format")).toHaveLength(1);
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("historyLimit — 양의 정수가 아니면 경고하고 20 을 쓴다", () => {
  it.each([
    ["\"30\"", "30", 1],
    ["0", 0, 1],
    ["30", 30, 0],
    ["키 없음", undefined, 0],
  ] as const)("CS-24 historyLimit %s → config.history_limit_invalid %i건", async (_name, value, warnings) => {
    const config = value === undefined ? {} : { historyLimit: value };
    const app = await boot({}, { prepare: writeConfig(JSON.stringify(config)) });
    try {
      const warned = app.logs().filter((entry) => entry.event === "config.history_limit_invalid");
      expect(warned).toHaveLength(warnings);
      if (warnings > 0) expect(warned[0]).toMatchObject({ level: "warn", value, used: 20 });
    } finally {
      await app.running.dispose();
      app.cleanup();
    }
  });
});

describe("도구 정책 파일에 minimatch 가 못 읽는 패턴 — Gateway 가 뜨지 않는다 (T-1814)", () => {
  it("T1814 E1 못 읽는 패턴이면 Gateway 가 78 로 끝난다 — stderr 에 경로·규칙 번호, 패턴 글자는 없다", async () => {
    // The tool-policy exit goes through the boot host's exit/stderr, the same path as a corrupt config (T-1817).
    const written: string[] = [];
    let policyPath = "";
    const port = await findFreePort();
    const failure = await boot(
      { PORT: String(port) },
      {
        exit: "throw",
        stderr: written,
        prepare: () => {
          policyPath = getDefaultToolPolicyConfigPath();
          fs.mkdirSync(path.dirname(policyPath), { recursive: true });
          fs.writeFileSync(policyPath, `rules: ${JSON.stringify([{ effect: "deny", tools: [P_EXT] }])}\n`, "utf-8");
        },
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GatewayExit);
    const exit = failure as GatewayExit;
    try {
      expect(exit.code).toBe(78);
      const text = written.join("");
      expect(text).toContain("[error]");
      expect(text).toContain(policyPath);
      expect(text).toContain("rule 1, pattern 1");
      expect(text).not.toContain(UNREADABLE_PATTERN_MARK);
      expect(await canConnect(port)).toBe(false);
    } finally {
      exit.cleanup();
    }
  });
});
