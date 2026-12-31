/**
 * T-1189 — `/skills new` 는 이름과, 적었으면 목적(T-2321)만 `skill.new` 로 보낸다. 지시문은 Gateway 가 만든다(도구 이름을 세션의 provider 로 채워야 해서).
 * 그 run 은 이 창의 run 이다 — `chat.send` 로 보내던 때처럼 초안 승인 질문(T-1173)이 이 창에 뜬다.
 */
import { describe, expect, it, vi } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Frame = Record<string, unknown>;

const COMPLETED = { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 };

function setup(connected = true) {
  const client = new WsReplClient({ locale: "ko" });
  const sent: Frame[] = [];
  (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
    sent.push(f as Frame);
    return connected;
  };
  const cbs = {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onForeignRunStart: vi.fn(),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onNotice: vi.fn(),
    onConnectionLost: vi.fn(),
    onOwnRunSkillDrafts: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
  };
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  const handle = (frame: Frame) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(client, frame, cbs);
  const agent = (runId: string, stream: string, data?: unknown) =>
    handle({ type: "event", event: "agent", payload: { stream, runId, data } });
  return { client, sent, cbs, agent };
}

describe("WsReplClient.requestSkillNew (T-1189)", () => {
  it("K24 skill.new 를 sessionKey·name 만 담아 한 번 보내고 chat.send 는 보내지 않는다", () => {
    const { client, sent } = setup();
    client.requestSkillNew("deploy-check", "project:p1:cli:main");
    expect(sent.filter((f) => f["method"] === "chat.send")).toHaveLength(0);
    const requests = sent.filter((f) => f["method"] === "skill.new");
    expect(requests).toHaveLength(1);
    expect(requests[0]!["params"]).toEqual({ sessionKey: "project:p1:cli:main", name: "deploy-check" });
  });

  it("K24 보낸 프레임 어디에도 지시문 조각이 없다 — 문장은 Gateway 몫", () => {
    const { client, sent } = setup();
    client.requestSkillNew("deploy-check", "project:p1:cli:main");
    const firstLine = MODEL_COPY.messages.skillNew.instruction.split("\n")[0]!.split("{{")[0]!;
    expect(JSON.stringify(sent)).not.toContain(firstLine);
  });

  it("T-2321 목적을 적었으면 purpose 칸으로 그대로 보내고, 없으면 칸도 없다", () => {
    const { client, sent } = setup();
    client.requestSkillNew("deploy-check", "project:p1:cli:main", "배포 전\n  점검");
    client.requestSkillNew("deploy-check", "project:p1:cli:main");
    const params = sent.filter((f) => f["method"] === "skill.new").map((f) => f["params"] as Frame);
    expect(params).toHaveLength(2);
    expect(params[0]).toEqual({ sessionKey: "project:p1:cli:main", name: "deploy-check", purpose: "배포 전\n  점검" });
    expect(Object.keys(params[1]!).sort()).toEqual(["name", "sessionKey"]);
    expect(sent.some((f) => f["method"] === "chat.send")).toBe(false);
    expect(JSON.stringify(sent)).not.toContain(MODEL_COPY.messages.skillNew.purpose);
  });

  it("받아들인 run 은 이 창의 run 이다 — 그 run 이 저장한 초안 이름이 끝에 넘어온다 (T-1173 회귀)", () => {
    const { client, sent, cbs, agent } = setup();
    client.requestSkillNew("deploy-check", "project:p1:cli:main");
    const req = sent.find((f) => f["method"] === "skill.new")!;
    pendingOf(client).get(req["id"] as string)!({ runId: "r1", status: "accepted" });
    agent("r1", "notice", {
      kind: "skill.draft",
      message: "📝 deploy-check",
      severity: "info",
      skillDraft: { name: "deploy-check" },
    });
    agent("r1", "run.completed", COMPLETED);
    expect(cbs.onOwnRunSkillDrafts).toHaveBeenCalledWith(["deploy-check"]);
  });

  it("T-2390 K1 보냈으면 true 이고 알림이 없다", () => {
    const { client, sent, cbs } = setup();
    expect(client.requestSkillNew("deploy-check", "project:p1:cli:main")).toBe(true);
    expect(sent.filter((f) => f["method"] === "skill.new")).toHaveLength(1);
    expect(cbs.onNotice).not.toHaveBeenCalled();
  });

  it.each([
    ["K2 연결이 끊겼으면", false, "project:p1:cli:main", 1],
    ["K3 아직 대화 키가 없으면 프레임 없이", true, "", 0],
  ] as const)("T-2390 %s false 이고 못 보냈다는 알림이 한 번 뜬다", (_name, connected, key, frames) => {
    const { client, sent, cbs } = setup(connected);
    expect(client.requestSkillNew("deploy-check", key, "배포 점검")).toBe(false);
    expect(sent).toHaveLength(frames);
    expect(cbs.onNotice.mock.calls.map((call) => call[1])).toEqual([cliText("ko").connection.messageNotSent]);
  });

  it("삭제된 프로젝트 거부는 Gateway 문장을 알림으로 보인다", () => {
    const { client, sent, cbs } = setup();
    client.requestSkillNew("x", "project:news:cli:main");
    const req = sent.find((f) => f["method"] === "skill.new")!;
    pendingOf(client).get(req["id"] as string)!({ ok: false, reason: "project-deleted", projectId: "news", text: "삭제됨" });
    expect(cbs.onNotice).toHaveBeenCalledWith("project-deleted", "삭제됨", expect.objectContaining({ severity: "warning" }));
  });
});
