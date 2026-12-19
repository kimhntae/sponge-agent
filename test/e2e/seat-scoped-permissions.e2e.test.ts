/**
 * bypass·"이 세션" 승인은 자리(세션 키) 기준 — 두 자리가 같은 대화를 보아도 번지지 않는다 (T-942 D33, PM-14·PM-08).
 *
 * 대화는 프로젝트 소속이라 CLI 자리와 본인 Telegram 1:1 자리가 같은 대화(sessionId)를 가리킨다. 권한은 그 대화가 아니라
 * 들어온 자리를 따라야 한다 — CLI 에서 켠 bypass 가 같은 대화의 Telegram 메시지에 적용되면 PM-14 가 뚫린다.
 * 단위 테스트는 저장소가 키별이라는 것만 본다. 여기서는 실제 조립 위에서 두 자리가 정말 같은 대화를 볼 때를 본다.
 *
 * Telegram 자리는 어댑터 입구(grammy 대역의 `message:text`)로만 본인 대화에 붙는다 — WS `agent` 로 Telegram 모양 키에
 * run 을 넣으면 새 대화가 생겨 이 조건이 성립하지 않는다. 그래서 봇은 대역, 소유자 id 는 설정, 모델은 대본(`scripted-gateway`)이다.
 * (옛 통합 TC-CHAT-35 를 옮겼다.)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { failureOf, type Frame } from "../helpers/gateway-boot.js";
import { botState, mockApi, mockBot } from "../helpers/telegram-grammy-mock.js";
import { approvalRequests, logsOf, OWNER_KEY, useScriptedGateway } from "../helpers/scripted-gateway.js";

vi.mock("grammy", async () => (await import("../helpers/telegram-grammy-mock.js")).grammyModule);

const scripted = useScriptedGateway();

const OWNER = 4242;
const TG_KEY = normalizeStoreSessionKey(chatIdToSessionKey(OWNER, "alpha"));
const CLI_KEY = normalizeStoreSessionKey(OWNER_KEY);
const WAIT = { timeout: 10_000, interval: 25 };

const payloadOf = (frame: Frame): Frame => (frame["payload"] as Frame | undefined) ?? {};

/** 소유자 1:1 채팅에서 온 글 한 줄 — 실제 어댑터의 `message:text` 핸들러로 넣는다. */
async function ownerSays(text: string): Promise<void> {
  await botState.handler!({
    chat: { id: OWNER, type: "private" },
    from: { id: OWNER },
    message: { message_id: 1, text },
  } as never);
}

/** 어댑터가 보낸 승인 창의 버튼 데이터(`pa:<requestId>:<scope>`) — 가장 최근 창. */
function approvalButtons(): string[] {
  for (const call of [...mockApi.sendMessage.mock.calls].reverse()) {
    const markup = (call[2] as { reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } } | undefined)
      ?.reply_markup;
    const data = (markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? "");
    if (data.some((d) => d.startsWith("pa:"))) return data;
  }
  return [];
}

async function pressApproval(scope: string): Promise<void> {
  const button = approvalButtons().find((d) => d.endsWith(`:${scope}`));
  expect(button, `승인 창에 ${scope} 버튼`).toBeDefined();
  const [, requestId, answer] = button!.split(":");
  const handler = mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes("pa:"))?.[1] as
    | ((ctx: unknown) => Promise<void>)
    | undefined;
  await handler!({
    match: [button, requestId, answer],
    from: { id: OWNER },
    chat: { id: OWNER, type: "private" },
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
  });
}

const asksFor = (key: string) =>
  logsOf(appRef.current!, "path_boundary.ask").filter((entry) => entry["sessionKey"] === key);
const completedRuns = () => logsOf(appRef.current!, "agent.run.completed").length;
const acceptedOn = (key: string) =>
  logsOf(appRef.current!, "agent.run.accepted").filter((entry) => entry["sessionKey"] === key);
const appRef: { current: Awaited<ReturnType<typeof scripted.launch>>["app"] | undefined } = { current: undefined };

/** Telegram 소유자 글 하나로 run 하나를 끝까지 — 대본의 도구 호출이 나가고 run 이 끝날 때까지. */
async function telegramTurn(target: string, answer?: string): Promise<void> {
  const done = completedRuns();
  scripted.queue([{ name: "write_file", input: { path: target, content: "tg" } }]);
  await ownerSays(`${target} 에 써 줘`);
  if (answer !== undefined) {
    await vi.waitFor(() => expect(approvalButtons().length).toBeGreaterThan(0), WAIT);
    await pressApproval(answer);
  }
  await vi.waitFor(() => expect(completedRuns()).toBeGreaterThan(done), WAIT);
  expect(scripted.pending(), "대본의 도구 호출이 나갔다").toEqual([]);
}

describe("bypass·이 세션 승인은 자리 기준 — 같은 대화를 보는 CLI·Telegram (T-942 D33)", () => {
  it("PM-14 PM-08 CLI 의 bypass 는 같은 대화의 Telegram 자리에 번지지 않고, Telegram 의 '이 세션' 승인은 CLI 자리에 번지지 않는다", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-seat-perm-"));
    scripted.cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    const cliFile = path.join(outside, "cli.txt");
    const tgFile = path.join(outside, "tg.txt");

    mockApi.sendMessage.mockClear();
    mockBot.callbackQuery.mockClear();
    const { app, client } = await scripted.launch({
      prepare: () => {
        const configPath = getDefaultConfigPath();
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({ channels: { telegram: { ownerId: OWNER } } }));
      },
    }, { TELEGRAM_BOT_TOKEN: "123:fake-token" });
    appRef.current = app;
    scripted.cleanups.push(() => void (appRef.current = undefined));
    // 봇 토큰은 가짜다 — grammy 가 대역이라 밖으로 나가지 않는다.
    expect(botState.handler, "Telegram 어댑터가 떴다").not.toBeNull();

    // 이 채팅을 CLI 와 같은 프로젝트에 묶는다 — 묶지 않으면 Telegram 은 기본 프로젝트(daily)로 간다.
    await ownerSays("/project use alpha");
    expect((await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    // 본인 대화에 지난 턴이 있어야 Telegram 자리가 그 대화로 붙는다.
    await scripted.run(client, OWNER_KEY, []);

    // ① CLI 에서 bypass on → CLI 의 밖 경로 쓰기는 묻지 않고 된다.
    expect(failureOf(await client.request("bypass.set", { sessionKey: OWNER_KEY, on: true }))).toBeUndefined();
    await scripted.run(client, OWNER_KEY, [{ name: "write_file", input: { path: cliFile, content: "cli" } }]);
    expect(fs.readFileSync(cliFile, "utf-8")).toBe("cli");
    expect(approvalRequests(app, client)).toEqual([]);

    // ② 같은 대화의 Telegram 소유자 자리 — 밖 경로 쓰기는 묻는다(CLI 의 bypass 가 번지지 않았다).
    await telegramTurn(tgFile, "session");
    const cliSession = acceptedOn(CLI_KEY).at(-1)?.["sessionId"];
    const tgSession = acceptedOn(TG_KEY).at(-1)?.["sessionId"];
    expect(cliSession, "CLI run 의 대화").toBeDefined();
    expect(tgSession, "두 자리가 같은 대화를 본다 — 이 조건이 없으면 아래 단언은 아무것도 보지 않는다").toBe(cliSession);
    expect(asksFor(TG_KEY)).toHaveLength(1);
    // ③ '이 세션' 으로 허용하니 쓰기가 됐다.
    expect(fs.readFileSync(tgFile, "utf-8")).toBe("tg");

    // ④ Telegram 자리는 같은 경로를 다시 묻지 않는다.
    const buttonsBefore = mockApi.sendMessage.mock.calls.length;
    fs.rmSync(tgFile);
    await telegramTurn(tgFile);
    expect(fs.readFileSync(tgFile, "utf-8")).toBe("tg");
    expect(asksFor(TG_KEY)).toHaveLength(1);
    expect(mockApi.sendMessage.mock.calls.slice(buttonsBefore).filter((call) => JSON.stringify(call[2] ?? {}).includes("pa:"))).toEqual([]);

    // ⑤ CLI 에서 bypass off → Telegram 이 허용한 그 경로도 CLI 자리는 묻는다('이 세션' 승인이 번지지 않았다).
    expect(payloadOf(await client.request("bypass.set", { sessionKey: OWNER_KEY, on: false }))["on"]).toBe(false);
    expect(asksFor(CLI_KEY)).toEqual([]);
    const pending = scripted.run(client, OWNER_KEY, [{ name: "write_file", input: { path: tgFile, content: "cli-again" } }]);
    await vi.waitFor(() => expect(asksFor(CLI_KEY)).toHaveLength(1), WAIT);
    const confirm = await vi.waitFor(() => {
      const frame = client.frames.find((f) => f["method"] === PERMISSION_CHALLENGE_METHOD);
      expect(frame).toBeDefined();
      return frame!;
    }, WAIT);
    client.respond(String(confirm["id"]), { allowed: false });
    await pending;
    expect(fs.readFileSync(tgFile, "utf-8")).toBe("tg");
  });
});
