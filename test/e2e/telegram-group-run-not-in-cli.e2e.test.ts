/**
 * Telegram 그룹 대화의 run 이 어느 CLI 창에도 보이지 않는 **배선** — 실제 조립(Gateway·Telegram 어댑터·WS)을 띄우고
 * grammy 만 대역으로 바꿔, 허용 그룹의 메시지가 만든 run 의 이벤트가 열린 CLI 창 둘에 한 프레임도 가지 않는지 본다
 * (옛 통합 TC-GW-ROUTE-06 의 판정).
 *
 * 게이트웨이 단위 테스트(`in-memory-ws-gateway-routing.test.ts` W1·`in-memory-ws-gateway-conversation-events.test.ts` E3)는
 * "등록되지 않은 run 은 어느 연결에도 가지 않는다" 를 본다. 여기는 Telegram 경로가 실제로 그 run 을 어떤 연결에도 등록하지
 * 않는지 — 조립 전체에서. 부정 단언은 양성 장벽 뒤에서만 한다: 같은 run 의 답이 Telegram 그룹에는 갔다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { botState, mockApi } from "../helpers/telegram-grammy-mock.js";
import { OWNER_KEY, useScriptedGateway } from "../helpers/scripted-gateway.js";

vi.mock("grammy", async () => (await import("../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 7100;
const OTHER = 7101;
const GROUP = -1007100;
/** The scripted model's answer when its script is empty. */
const REPLY = "끝";

const { cleanups, launch } = useScriptedGateway();

async function until<T>(what: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`기다림 초과: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const sentToGroup = (): string[] =>
  [...mockApi.sendMessage.mock.calls, ...mockApi.editMessageText.mock.calls]
    .filter((call) => call[0] === GROUP)
    .map((call) => String(call[2] ?? call[1]));

describe("Telegram 그룹 run 은 CLI 창에 가지 않는다 (옛 TC-GW-ROUTE-06)", () => {
  it("W1 E3 허용 그룹의 run — 답은 그룹에 가고, 같은 프로젝트 창·다른 프로젝트 창 어디에도 그 run 의 프레임이 없다", async () => {
    botState.handler = null;
    mockApi.sendMessage.mockClear();
    mockApi.editMessageText.mockClear();
    const { app, client } = await launch(
      {
        prepare: () => {
          const configPath = getDefaultConfigPath();
          fs.mkdirSync(path.dirname(configPath), { recursive: true });
          fs.writeFileSync(configPath, JSON.stringify({ channels: { telegram: { ownerId: OWNER, allowedChatIds: [GROUP] } } }));
        },
      },
      { TELEGRAM_BOT_TOKEN: "123:fake-token" },
    );
    expect(botState.handler, "Telegram 어댑터가 메시지 핸들러를 걸었다").not.toBeNull();

    // Window 1 sits in alpha (the project the group is routed to); window 2 in another project.
    expect(failureOf(await client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))).toBeUndefined();
    const other = await connectClient(app.port);
    cleanups.push(() => other.close());
    expect(failureOf(await other.request("project.new", { name: "beta" }))).toBeUndefined();
    const betaKey = storeSessionKey({ projectId: "beta", rest: CLI_MAIN_SESSION_REST });
    expect(failureOf(await other.request("session.init", { sessionKey: betaKey, cwd: "/tmp" }))).toBeUndefined();
    const marks = [client.frames.length, other.frames.length] as const;

    await botState.handler!({
      chat: { id: GROUP, type: "supergroup" },
      from: { id: OTHER },
      message: { message_id: 1, text: "질문 하나" },
    } as never);

    // Positive barrier: the run happened and its answer reached the group.
    await until("그룹에 답이 간다", () => (sentToGroup().some((text) => text.includes(REPLY)) ? true : undefined));
    expect(app.logs().some((entry) => entry["event"] === "telegram.admission.blocked")).toBe(false);

    const after = [client.frames.slice(marks[0]), other.frames.slice(marks[1])];
    for (const frames of after) {
      const events = frames.filter((frame: Frame) => frame["type"] === "event");
      const text = JSON.stringify(events);
      expect(text).not.toContain(REPLY);
      expect(text).not.toContain("질문 하나");
      expect(text).not.toContain(String(GROUP));
    }
  });
});
