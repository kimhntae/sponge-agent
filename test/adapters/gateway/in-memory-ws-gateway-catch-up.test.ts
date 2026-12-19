import { describe, it, expect, vi } from "vitest";
import { RESUME_RESTORE_TURNS } from "../../../src/core/sessions/conversation-list.js";
import { createAgentGateway } from "../../helpers/create-app.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

/** T-234 — 새 창이 합류할 때 받는 것: `/resume` 과 같은 기록 읽기 + 그 창에 이벤트가 올 진행 중 run(자리의 run, 없으면 자리가 가리키는 대화의 run — T-950 D4). */
const KEY = "project:p1:cli:main";

/** A seat pointer snapshot naming conversation `sessionId`. */
const seat = (sessionId: string) => ({
  sessionId,
  key: KEY,
  createdAt: "",
  updatedAt: "",
  lastRunId: null,
  usage: { input: 0, output: 0 } as never,
});

function window(gateway: ReturnType<typeof createAgentGateway>["gateway"], key: ReturnType<typeof normalizeStoreSessionKey>) {
  const conn = gateway.openConnection();
  conn.connected = true;
  conn.attachSession(key);
  conn.drainOutbox();
  return conn;
}

describe("InMemoryWsGateway.sessionCatchUp (T-234)", () => {
  it("S1 recent 는 /resume 과 같은 읽기(includeTools·RESUME_RESTORE_TURNS)의 messages 다", () => {
    const { gateway, agentService } = createAgentGateway();
    const lines = [{ role: "user", text: "지난 말", runId: "r0" }];
    const spy = vi.spyOn(agentService, "getChatHistory").mockReturnValue({ status: "ok", sessionKey: KEY, messages: lines as never, newerLines: 0 });

    expect(gateway.sessionCatchUp(KEY).recent).toEqual(lines);
    expect(spy).toHaveBeenCalledWith(KEY, { includeTools: true, turns: RESUME_RESTORE_TURNS });
  });

  it("T-1752 NL-17 더 새 줄이 3 이면 recentNewerLines 3, 0 이면 키가 없다 — session.init 응답에 그대로 펼쳐진다", () => {
    const { gateway, agentService } = createAgentGateway();
    const lines = [{ role: "user", text: "지난 말", runId: "r0" }];
    const spy = vi.spyOn(agentService, "getChatHistory");
    spy.mockReturnValue({ status: "ok", sessionKey: KEY, messages: lines as never, newerLines: 3 });
    expect(gateway.sessionCatchUp(KEY)).toMatchObject({ recent: lines, recentNewerLines: 3 });
    spy.mockReturnValue({ status: "ok", sessionKey: KEY, messages: lines as never, newerLines: 0 });
    expect(gateway.sessionCatchUp(KEY)).not.toHaveProperty("recentNewerLines");
  });

  it("S2 진행 중 run 이 연결이 낸 run 이면 activeRunId 로 싣는다", () => {
    const { gateway, runtime } = createAgentGateway();
    const conn = gateway.openConnection();
    vi.spyOn(runtime.runStore, "getActiveRunIdForSession").mockReturnValue("live");
    gateway.registerRun("live", conn.connId);

    expect(gateway.sessionCatchUp(KEY).activeRunId).toBe("live");
  });

  it("K1 (S3 대체) 자리가 가리키는 대화에 다른 자리(Telegram 모양)의 run 이 돌면 activeRunId 로 싣는다 (T-950 D4)", () => {
    const { gateway, runtime, agentService } = createAgentGateway();
    vi.spyOn(agentService, "getSession").mockReturnValue(seat("C"));
    vi.spyOn(runtime.runStore, "getActiveRunIdForConversation").mockImplementation((id) => (id === "C" ? "tg-run" : null));

    expect(gateway.sessionCatchUp(KEY).activeRunId).toBe("tg-run");
  });

  it("K2 다른 대화에만 run 이 돌면 activeRunId 가 없다", () => {
    const { gateway, runtime, agentService } = createAgentGateway();
    vi.spyOn(agentService, "getSession").mockReturnValue(seat("C"));
    vi.spyOn(runtime.runStore, "getActiveRunIdForConversation").mockImplementation((id) => (id === "D" ? "other-run" : null));

    expect(gateway.sessionCatchUp(KEY)).not.toHaveProperty("activeRunId");
  });

  it("K4 activeRunId 를 받은 창만 그 run 의 다음 조각을 받는다 — 따라잡기와 배분이 같은 판정", () => {
    const { gateway, runtime, agentService } = createAgentGateway();
    const KC = normalizeStoreSessionKey("project:p1:cli:c");
    const KD = normalizeStoreSessionKey("project:p1:cli:d");
    vi.spyOn(agentService, "getSession").mockImplementation((key) => (key === KC ? seat("C") : key === KD ? seat("D") : null));
    vi.spyOn(runtime.runStore, "getActiveRunIdForConversation").mockImplementation((id) => (id === "C" ? "tg-run" : null));
    const onC = window(gateway, KC);
    const onD = window(gateway, KD);

    expect(gateway.sessionCatchUp(KC).activeRunId).toBe("tg-run");
    expect(gateway.sessionCatchUp(KD)).not.toHaveProperty("activeRunId");
    gateway.pushRunEvent("tg-run", "project:p1:telegram:dm:1", "C", "agent", { runId: "tg-run", stream: "chunk" });

    expect(onC.drainOutbox()).toHaveLength(1);
    expect(onD.drainOutbox()).toHaveLength(0);
  });

  it("끝 이벤트가 나간 run 은 activeRunId 로 싣지 않는다 (T-950 D8)", () => {
    const { gateway, runtime } = createAgentGateway();
    vi.spyOn(runtime.runStore, "getActiveRunIdForSession").mockReturnValue("done");
    gateway.unregisterRun("done");

    expect(gateway.sessionCatchUp(KEY)).not.toHaveProperty("activeRunId");
  });

  it("S3b 진행 중 run 이 없으면 activeRunId 가 없다", () => {
    const { gateway } = createAgentGateway();
    expect(gateway.sessionCatchUp(KEY)).not.toHaveProperty("activeRunId");
  });
});

describe("sessionCatchUp 의 activeRunChannel — 도중에 붙은 창이 그 run 의 채널을 안다 (T-1004)", () => {
  it("K5 대화의 Telegram 자리 run 이면 activeRunChannel: telegram 을 함께 싣는다", () => {
    const { gateway, runtime, agentService } = createAgentGateway();
    vi.spyOn(agentService, "getSession").mockReturnValue(seat("C"));
    vi.spyOn(runtime.runStore, "getActiveRunIdForConversation").mockImplementation((id) => (id === "C" ? "tg-run" : null));
    vi.spyOn(runtime.runStore, "getRunChannel").mockImplementation((id) => (id === "tg-run" ? "telegram" : undefined));

    expect(gateway.sessionCatchUp(KEY)).toMatchObject({ activeRunId: "tg-run", activeRunChannel: "telegram" });
  });

  it("K6 연결이 낸 CLI 자리 run 이면 그 run 의 채널(cli)을 싣는다 — 다른 run 의 채널이 아니다", () => {
    const { gateway, runtime } = createAgentGateway();
    vi.spyOn(runtime.runStore, "getActiveRunIdForSession").mockReturnValue("cli-run");
    vi.spyOn(runtime.runStore, "getRunChannel").mockImplementation((id) => (id === "cli-run" ? "cli" : id === "tg-run" ? "telegram" : undefined));

    expect(gateway.sessionCatchUp(KEY)).toMatchObject({ activeRunId: "cli-run", activeRunChannel: "cli" });
  });

  it("K7 run 이 없거나 · 끝 이벤트가 나갔거나 · 다른 대화에만 있으면 두 칸 다 없다", () => {
    const none = createAgentGateway();
    vi.spyOn(none.runtime.runStore, "getRunChannel").mockReturnValue("telegram");
    const a = none.gateway.sessionCatchUp(KEY);
    expect(a).not.toHaveProperty("activeRunId");
    expect(a).not.toHaveProperty("activeRunChannel");

    const ended = createAgentGateway();
    vi.spyOn(ended.runtime.runStore, "getActiveRunIdForSession").mockReturnValue("done");
    vi.spyOn(ended.runtime.runStore, "getRunChannel").mockReturnValue("telegram");
    ended.gateway.unregisterRun("done");
    const b = ended.gateway.sessionCatchUp(KEY);
    expect(b).not.toHaveProperty("activeRunId");
    expect(b).not.toHaveProperty("activeRunChannel");

    const other = createAgentGateway();
    vi.spyOn(other.agentService, "getSession").mockReturnValue(seat("C"));
    vi.spyOn(other.runtime.runStore, "getActiveRunIdForConversation").mockImplementation((id) => (id === "D" ? "other-run" : null));
    vi.spyOn(other.runtime.runStore, "getRunChannel").mockReturnValue("telegram");
    const c = other.gateway.sessionCatchUp(KEY);
    expect(c).not.toHaveProperty("activeRunId");
    expect(c).not.toHaveProperty("activeRunChannel");
  });

  it("K8 채널 없는 run 이면 activeRunId 만 싣는다", () => {
    const { gateway, runtime } = createAgentGateway();
    vi.spyOn(runtime.runStore, "getActiveRunIdForSession").mockReturnValue("plain");

    const result = gateway.sessionCatchUp(KEY);
    expect(result.activeRunId).toBe("plain");
    expect(result).not.toHaveProperty("activeRunChannel");
  });
});
