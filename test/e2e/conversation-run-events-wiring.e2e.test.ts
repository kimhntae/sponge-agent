/**
 * 대화 기준 실행 이벤트 — 실제 런타임·세션 스토어·Gateway 조립 위에서 (T-950 §5 X1).
 *
 * 본인 Telegram 1:1 자리와 CLI 창의 자리가 같은 대화를 가리킨다. 어떤 연결도 내지 않은(Telegram 모양) run 을 런타임에
 * 직접 넣으면, 런타임의 `onEvent` → Gateway 배분 배선이 이벤트의 `sessionId`·`run.started.channel` 을 실어 CLI 창에 보내는지
 * 본다. 단위 테스트는 자리 포인터를 spy 로 세우지만, 여기서는 세션 스토어의 실제 `enterSeat` 가 세운다.
 * 실제 Telegram 전송·TUI 화면은 통합 TC(TC-CHAT-37)의 몫이다.
 */
import { describe, expect, it } from "vitest";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";
import { PERMISSION_CHALLENGE_METHOD } from "../../src/contracts/gateway/payloads.js";
import { normalizeStoreSessionKey } from "../../src/core/routing/session-key.js";
import type { SeatEnterOptions } from "../../src/contracts/sessions/store.js";
import type { SeatClass } from "../../src/core/sessions/conversation-list.js";
import { createAgentGateway } from "../helpers/create-app.js";
import { InMemorySessionStore } from "../helpers/in-memory-session-store.js";

const CLI_KEY = normalizeStoreSessionKey("project:p1:cli:main");
const OTHER_CLI_KEY = normalizeStoreSessionKey("project:p1:cli:other");
const TG_KEY = normalizeStoreSessionKey(chatIdToSessionKey(42, "p1"));
const OWNER_CLI: SeatEnterOptions = { kind: "owner-direct", channel: "cli", pinned: false, follow: true };
const OWNER_TG: SeatEnterOptions = { kind: "owner-direct", channel: "telegram", pinned: false, follow: true };

/** 조립의 분류기와 같은 모양(본인 Telegram id 42). */
function classify(key: string): SeatClass {
  if (key.endsWith(":cli:main")) return { kind: "owner-direct", pinned: false, channel: "cli" };
  const tg = /:tg:(-?\d+)(?::topic:\d+)?$/.exec(key);
  if (tg) return { kind: tg[1] === "42" ? "owner-direct" : "third-party", pinned: false, channel: "telegram" };
  return { kind: "third-party", pinned: false, channel: "cli" };
}

type Frame = Record<string, unknown>;
const agentStreams = (frames: unknown[]) =>
  frames
    .filter((f) => (f as Frame)["event"] === "agent")
    .map((f) => ((f as Frame)["payload"] as Frame)["stream"]);

describe("대화 기준 실행 이벤트 (T-950) — 실제 런타임 조립", () => {
  it("X1 같은 대화를 가리키는 CLI 창이 Telegram 모양 run 의 run.started(channel telegram)~run.completed 를 받고, 승인 창은 뜨지 않으며, 다른 대화의 창은 아무것도 받지 않는다", async () => {
    const sessionStore = new InMemorySessionStore(undefined, { classifySeat: classify });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { gateway, agentService } = createAgentGateway({
      sessionStore,
      runAttempt: async () => {
        await gate;
        return { assistantText: "답" };
      },
    });

    const cliSeat = sessionStore.enterSeat(CLI_KEY, OWNER_CLI).session;
    // 본인 대화에 지난 턴이 하나 있어야 Telegram 자리가 그 대화로 붙는다(붙기 규칙).
    sessionStore.markRunAccepted({ sessionKey: CLI_KEY, sessionId: cliSeat.sessionId, runId: "earlier", acceptedAt: new Date().toISOString() });
    const tgSeat = sessionStore.enterSeat(TG_KEY, OWNER_TG).session;
    expect(tgSeat.sessionId).toBe(cliSeat.sessionId);
    sessionStore.getOrCreateSession(OTHER_CLI_KEY);
    expect(sessionStore.getSession(OTHER_CLI_KEY)?.sessionId).not.toBe(cliSeat.sessionId);

    const open = (key: typeof CLI_KEY) => {
      const conn = gateway.openConnection();
      conn.connected = true;
      conn.attachSession(key);
      conn.drainOutbox();
      return conn;
    };
    const watcher = open(CLI_KEY);
    const other = open(OTHER_CLI_KEY);

    const run = agentService.startAgentRequest({ sessionKey: TG_KEY, message: "텔레그램 질문", channel: "telegram" });
    const runId = run.accepted.runId;

    // 진행 중 — 승인 요청은 이 run 을 낸 창이 없으니 어느 CLI 창에도 가지 않는다(자리를 따른다)
    const frames: unknown[] = [];
    await expect
      .poll(() => {
        frames.push(...watcher.drainOutbox());
        return agentStreams(frames).length;
      }, { timeout: 5000 })
      .toBeGreaterThan(0);
    expect(gateway.pushApprovalToRun(runId, "req-1", { kind: "bash", toolName: "bash", mode: "write", accesses: [], command: "x", scopes: ["once"] }, TG_KEY)).toBeUndefined();

    release();
    await agentService.waitForRun(runId, { timeoutMs: 5000 });

    frames.push(...watcher.drainOutbox());
    const streams = agentStreams(frames);
    expect(streams).toContain("run.started");
    expect(streams.indexOf("run.started")).toBeLessThan(streams.indexOf("run.completed"));
    expect(streams.at(-1)).toBe("run.completed");
    const started = frames.find((f) => ((f as Frame)["payload"] as Frame | undefined)?.["stream"] === "run.started") as Frame;
    expect((started["payload"] as Frame)["data"]).toMatchObject({ phase: "started", input: "텔레그램 질문", channel: "telegram" });
    expect(frames.filter((f) => (f as Frame)["method"] === PERMISSION_CHALLENGE_METHOD)).toEqual([]);

    expect(other.drainOutbox()).toEqual([]);
  });
});
