import { describe, it, expect, vi, beforeEach } from "vitest";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { applyCronJobs, applyRunningSystemJobs } from "../../../../src/adapters/channels/cli/session-init-apply.js";
import { pendingOf } from "./ws-repl-client-harness.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

// Test the internal handleFrame logic by accessing the private method via cast.
// This avoids needing a real WebSocket server.

type HandleFrameFn = (frame: Record<string, unknown>, cb: Callbacks) => void;
type Callbacks = {
  onConnected: (hello: unknown) => void;
  onRunStart: (runId: string) => void;
  onChunk: (delta: string, fullText: string) => void;
  onToolStart: (runId: string, toolUseId: string, toolName: string, args: unknown) => void;
  onToolDone: (runId: string, toolUseId: string, result: unknown, isError: boolean) => void;
  onRunEnd: (runId: string, status: "completed" | "failed" | "aborted", usage?: unknown, error?: string) => void;
  onPermissionChallenge: (requestId: string, command: string) => void;
  onCronActivity?: (activity: unknown) => void;
  onCronResult?: (sessionKey: string, text: string) => void;
  onSecurityAlert?: (sessionKey: string, text: string) => void;
  onNotice?: (kind: string, message: string, options?: unknown) => void;
  onError: (err: Error) => void;
  onClose: () => void;
};

function getHandleFrame(client: WsReplClient): HandleFrameFn {
  return (client as unknown as { handleFrame: HandleFrameFn }).handleFrame.bind(client);
}

function getPendingRequests(client: WsReplClient) {
  return pendingOf(client);
}
function mockSendFrame(client: WsReplClient, frames: unknown[]): void {
  (client as unknown as { sendFrame: (f: unknown) => void }).sendFrame = (f) => frames.push(f);
}
function setCallbacks(client: WsReplClient, cbs: Partial<WsReplClientCallbacks>): void {
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
}

function makeCbs(overrides?: Partial<Callbacks>): Callbacks {
  return {
    onConnected: vi.fn(),
    onRunStart: vi.fn(),
    onChunk: vi.fn(),
    onToolStart: vi.fn(),
    onToolDone: vi.fn(),
    onRunEnd: vi.fn(),
    onPermissionChallenge: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

describe("WsReplClient.handleFrame", () => {
  let client: WsReplClient;
  let handleFrame: HandleFrameFn;

  beforeEach(() => {
    client = new WsReplClient({ locale: "ko" });
    handleFrame = getHandleFrame(client);
  });

  it("stream=run.started → onRunStart로 라우팅", () => {
    const cbs = makeCbs();
    handleFrame(
      { type: "event", event: "agent", payload: { stream: "run.started", runId: "r1" } },
      cbs,
    );
    expect(cbs.onRunStart).toHaveBeenCalledWith("r1");
  });

  it("stream=chunk → onChunk로 라우팅 후 fullText 누적", () => {
    const cbs = makeCbs();
    handleFrame(
      { type: "event", event: "agent", payload: { stream: "run.started", runId: "r1" } },
      cbs,
    );
    handleFrame(
      { type: "event", event: "agent", payload: { stream: "chunk", runId: "r1", data: { delta: "hello" } } },
      cbs,
    );
    handleFrame(
      { type: "event", event: "agent", payload: { stream: "chunk", runId: "r1", data: { delta: " world" } } },
      cbs,
    );
    expect(cbs.onChunk).toHaveBeenNthCalledWith(1, "hello", "hello");
    expect(cbs.onChunk).toHaveBeenNthCalledWith(2, " world", "hello world");
  });

  it("stream=tool.start → onToolStart로 라우팅", () => {
    const cbs = makeCbs();
    handleFrame(
      {
        type: "event",
        event: "agent",
        payload: {
          stream: "tool.start",
          runId: "r1",
          data: { toolUseId: "t1", toolName: "bash", args: { command: "ls" } },
        },
      },
      cbs,
    );
    expect(cbs.onToolStart).toHaveBeenCalledWith("r1", "t1", "bash", { command: "ls" });
  });

  it("stream=tool.done → onToolDone으로 라우팅", () => {
    const cbs = makeCbs();
    handleFrame(
      {
        type: "event",
        event: "agent",
        payload: {
          stream: "tool.done",
          runId: "r1",
          data: { toolUseId: "t1", result: "output", isError: false },
        },
      },
      cbs,
    );
    expect(cbs.onToolDone).toHaveBeenCalledWith("r1", "t1", "output", false);
  });

  it("stream=run.completed → onRunEnd로 라우팅", () => {
    const cbs = makeCbs();
    handleFrame(
      { type: "event", event: "agent", payload: { stream: "run.completed", runId: "r1" } },
      cbs,
    );
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "completed", undefined);
  });

  it("stream=run.failed → 에러 메시지와 함께 onRunEnd로 라우팅", () => {
    const cbs = makeCbs();
    handleFrame(
      {
        type: "event",
        event: "agent",
        // 실제 방출 형태 (run-lifecycle.ts:257) — phase가 함께 실린다
        payload: { stream: "run.failed", runId: "r1", data: { phase: "error", message: "oops" } },
      },
      cbs,
    );
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "failed", undefined, "oops");
  });

  it("stream=run.failed + payload 검증 실패 → 여전히 onRunEnd를 호출한다 (C-1)", () => {
    const cbs = makeCbs();
    handleFrame(
      {
        type: "event",
        event: "agent",
        payload: { stream: "run.failed", runId: "r1", data: { bogus: true } },
      },
      cbs,
    );
    // payload를 못 읽은 것과 run이 끝나지 않은 것은 다른 사건이다 —
    // 드롭하면 스피너가 영원히 돈다. 잃는 것은 메시지 표시뿐이다.
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "failed", undefined, "알 수 없는 오류");
  });

  it("type=req method=confirm → onPermissionChallenge로 라우팅", () => {
    const cbs = makeCbs();
    handleFrame(
      { type: "req", method: "confirm", id: "req-1", params: { command: "rm -rf /" } },
      cbs,
    );
    expect(cbs.onPermissionChallenge).toHaveBeenCalledWith("req-1", { command: "rm -rf /" });
  });

  // Phase B D-B8 — 새 필드는 좁혀서 읽고, 모르는 값은 버린다.
  it("T-B72 confirm params의 mode·paths·scopes를 파싱하고 모르는 범위는 버린다", () => {
    const cbs = makeCbs();
    handleFrame(
      {
        type: "req",
        method: "confirm",
        id: "req-2",
        params: {
          command: "read_file (read) /o/a",
          toolName: "read_file",
          kind: "path",
          mode: "read",
          paths: [{ path: "/o/a", mode: "read" }, { path: 3, mode: "read" }],
          scopes: ["once", "forever", "persistent"],
        },
      },
      cbs,
    );
    expect(cbs.onPermissionChallenge).toHaveBeenCalledWith("req-2", {
      command: "read_file (read) /o/a",
      toolName: "read_file",
      kind: "path",
      mode: "read",
      paths: [{ path: "/o/a", mode: "read" }],
      scopes: ["once", "persistent"],
    });
  });

  it("agent 아닌 이벤트 무시", () => {
    const cbs = makeCbs();
    handleFrame({ type: "event", event: "presence", payload: {} }, cbs);
    expect(cbs.onRunStart).not.toHaveBeenCalled();
    expect(cbs.onChunk).not.toHaveBeenCalled();
  });

  it("U-6: cronActivity 이벤트 → 파싱해 onCronActivity 호출 (CLI Ambient Status WS-2)", () => {
    const onCronActivity = vi.fn();
    const cbs = makeCbs({ onCronActivity });
    handleFrame(
      { type: "event", event: "cronActivity", payload: { jobId: "j1", name: "증류", status: "running" } },
      cbs,
    );
    expect(onCronActivity).toHaveBeenCalledWith({ jobId: "j1", name: "증류", status: "running" });
  });

  it("U-7: 손상된 cronActivity 페이로드는 조용히 무시(콜백 미호출)", () => {
    const onCronActivity = vi.fn();
    const cbs = makeCbs({ onCronActivity });
    handleFrame({ type: "event", event: "cronActivity", payload: { status: "unknown-status" } }, cbs);
    expect(onCronActivity).not.toHaveBeenCalled();
  });

  it("cronResult 이벤트 → 파싱해 onCronResult 호출 (크론 결과 배달)", () => {
    const onCronResult = vi.fn();
    const cbs = makeCbs({ onCronResult });
    handleFrame(
      { type: "event", event: "cronResult", payload: { sessionKey: "project:daily:cron:j1", text: "⏰ 브리핑\n\n내용" } },
      cbs,
    );
    expect(onCronResult).toHaveBeenCalledWith("project:daily:cron:j1", "⏰ 브리핑\n\n내용");
  });

  it("손상된 cronResult 페이로드는 조용히 무시(콜백 미호출)", () => {
    const onCronResult = vi.fn();
    const cbs = makeCbs({ onCronResult });
    handleFrame({ type: "event", event: "cronResult", payload: { sessionKey: "" } }, cbs);
    expect(onCronResult).not.toHaveBeenCalled();
  });

  // 2026-09-24 잔여 run §5-7 — 보안 경고는 크론 결과와 다른 이벤트다.
  it("W-2 securityAlert 이벤트 → onSecurityAlert 1회", () => {
    const onSecurityAlert = vi.fn();
    const cbs = makeCbs({ onSecurityAlert });
    handleFrame(
      { type: "event", event: "securityAlert", payload: { sessionKey: "project:x:cli:main", text: "⚠️ 경고" } },
      cbs,
    );
    expect(onSecurityAlert).toHaveBeenCalledTimes(1);
    expect(onSecurityAlert).toHaveBeenCalledWith("project:x:cli:main", "⚠️ 경고");
  });

  it("W-3 손상된 securityAlert 페이로드는 조용히 무시", () => {
    const onSecurityAlert = vi.fn();
    const cbs = makeCbs({ onSecurityAlert });
    expect(() =>
      handleFrame({ type: "event", event: "securityAlert", payload: { sessionKey: "x", text: 1 } }, cbs),
    ).not.toThrow();
    expect(onSecurityAlert).not.toHaveBeenCalled();
  });

  it("W-4 securityAlert는 onCronResult를 부르지 않는다 (의미 분리)", () => {
    const onCronResult = vi.fn();
    const onSecurityAlert = vi.fn();
    const cbs = makeCbs({ onCronResult, onSecurityAlert });
    handleFrame({ type: "event", event: "securityAlert", payload: { sessionKey: "s", text: "t" } }, cbs);
    expect(onCronResult).not.toHaveBeenCalled();
  });

  it("W-5 모르는 이벤트(securityAlertV2)는 어떤 콜백도 부르지 않는다 (구 CLI 모사)", () => {
    const onSecurityAlert = vi.fn();
    const onCronResult = vi.fn();
    const cbs = makeCbs({ onSecurityAlert, onCronResult });
    expect(() =>
      handleFrame({ type: "event", event: "securityAlertV2", payload: { sessionKey: "s", text: "t" } }, cbs),
    ).not.toThrow();
    expect(onSecurityAlert).not.toHaveBeenCalled();
    expect(onCronResult).not.toHaveBeenCalled();
  });
});

describe("WsReplClient.compact — CP-4", () => {
  it("CP-4a: compact() — sessions.compact RPC 프레임 전송", () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.compact("project:cli:abc");

    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({
      type: "req",
      method: "sessions.compact",
      params: { sessionKey: "project:cli:abc" },
    });
  });

  it("CP-4b: compact() — ok:true, summary 있으면 onCompacted 호출", () => {
    const onCompacted = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onCompacted });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.compact("project:cli:abc");

    const frame = sentFrames[0] as { id: string };
    const resolver = getPendingRequests(client).get(frame.id);
    resolver?.({ ok: true, compacted: true, summary: "요약 텍스트" });

    expect(onCompacted).toHaveBeenCalledWith("요약 텍스트");
  });

  // 압축은 in-place라 서버가 새 sessionKey를 돌려주지 않는다. 응답에 예전
  // 필드가 섞여 와도 CLI가 세션을 갈아타지 않아야 한다.
  it("CP-4b2: compact() — 응답의 잉여 필드를 세션 전환으로 해석하지 않는다", () => {
    const onCompacted = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onCompacted });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.compact("project:cli:abc");

    const frame = sentFrames[0] as { id: string };
    const resolver = getPendingRequests(client).get(frame.id);
    resolver?.({ ok: true, compacted: true, summary: "요약 텍스트", newSessionKey: "project:cli:new" });

    expect(onCompacted).toHaveBeenCalledWith("요약 텍스트");
  });

  it("CP-4c: compact() — ok:false면 onCompacted 미호출, onCompactFailed 호출", () => {
    const onCompacted = vi.fn();
    const onCompactFailed = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onCompacted, onCompactFailed });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.compact("project:cli:abc");

    const frame = sentFrames[0] as { id: string };
    const resolver = getPendingRequests(client).get(frame.id);
    resolver?.({ ok: false, reason: "session not found" });

    expect(onCompacted).not.toHaveBeenCalled();
    expect(onCompactFailed).toHaveBeenCalledWith("session not found");
  });

  /**
   * TC-6: `ok:true`인데 압축은 안 일어난 상태(컨텍스트가 이미 충분히 작음). `onCompacted`로
   * 흘리면 리듀서가 화면의 대화 기록을 요약 1건으로 갈아치우므로, **아무것도 압축하지 않은
   * 채 기록만 사라지는 데이터 손실**이 된다. 그래서 세 번째 분기가 필요하다.
   */
  it("CP-4d: compact() — ok:true·compacted:false면 onCompactSkipped 호출", () => {
    const onCompacted = vi.fn();
    const onCompactFailed = vi.fn();
    const onCompactSkipped = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onCompacted, onCompactFailed, onCompactSkipped });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.compact("project:cli:abc");

    const frame = sentFrames[0] as { id: string };
    getPendingRequests(client).get(frame.id)?.({
      ok: true,
      compacted: false,
      reason: "pruning did not reduce context",
    });

    expect(onCompactSkipped).toHaveBeenCalledWith("pruning did not reduce context");
    expect(onCompacted).not.toHaveBeenCalled();
    expect(onCompactFailed).not.toHaveBeenCalled();
  });

  /**
   * 압축 중 `/clear` — `/clear`는 화면·상태를 이미 새 세션으로 갈아끼웠는데 늦게 온 압축 응답이 같은
   * 콜백으로 들어오면, 새 화면에 옛 요약(`onCompacted`)이나 새 세션과 무관한 실패 줄(`onCompactFailed`)이 뜬다.
   * 세 응답 종류 모두 리셋 전에 보낸 요청의 것이면 버려야 한다.
   */
  describe("압축 중 /clear — 리셋 전 요청의 늦은 응답", () => {
    function setup() {
      const callbacks = {
        onCompacted: vi.fn(),
        onCompactFailed: vi.fn(),
        onCompactSkipped: vi.fn(),
      };
      const client = new WsReplClient({ locale: "ko" });
      setCallbacks(client, callbacks);
      const sentFrames: Array<{ id: string; method?: string }> = [];
      mockSendFrame(client, sentFrames as unknown[]);
      const respond = (frameIndex: number, payload: unknown) =>
        getPendingRequests(client).get(sentFrames[frameIndex]!.id)?.(payload);
      return { client, callbacks, respond };
    }

    it("CP-4e: 늦은 compacted 응답은 onCompacted를 부르지 않는다", () => {
      const { client, callbacks, respond } = setup();
      client.compact("project:cli:abc");
      client.resetSession("project:cli:abc");

      respond(0, { ok: true, compacted: true, summary: "옛 요약" });

      expect(callbacks.onCompacted).not.toHaveBeenCalled();
    });

    it("CP-4f: 늦은 failed 응답은 onCompactFailed를 부르지 않는다 (새 화면에 실패 줄이 뜨지 않는다)", () => {
      const { client, callbacks, respond } = setup();
      client.compact("project:cli:abc");
      client.resetSession("project:cli:abc");

      respond(0, { ok: false, reason: "세션이 바뀌어 압축 결과를 적용하지 않았습니다" });

      expect(callbacks.onCompactFailed).not.toHaveBeenCalled();
    });

    it("CP-4g: 늦은 skipped 응답은 onCompactSkipped를 부르지 않는다", () => {
      const { client, callbacks, respond } = setup();
      client.compact("project:cli:abc");
      client.resetSession("project:cli:abc");

      respond(0, { ok: true, compacted: false, reason: "pruning did not reduce context" });

      expect(callbacks.onCompactSkipped).not.toHaveBeenCalled();
    });

    it("CP-4h: 리셋 뒤 새로 보낸 압축은 살아 있고, 리셋 전 요청의 응답만 버려진다", () => {
      const { client, callbacks, respond } = setup();
      client.compact("project:cli:abc"); // frame 0 — 리셋 전
      client.resetSession("project:cli:abc"); // frame 1
      client.compact("project:cli:abc"); // frame 2 — 리셋 뒤

      respond(0, { ok: true, compacted: true, summary: "옛 요약" });
      respond(2, { ok: true, compacted: true, summary: "새 요약" });

      expect(callbacks.onCompacted).toHaveBeenCalledTimes(1);
      expect(callbacks.onCompacted).toHaveBeenCalledWith("새 요약");
    });

    it("CP-4i: 리셋이 없으면 응답은 그대로 전달된다 (세대가 바뀐 적 없다)", () => {
      const { client, callbacks, respond } = setup();
      client.compact("project:cli:abc");

      respond(0, { ok: true, compacted: true, summary: "요약" });

      expect(callbacks.onCompacted).toHaveBeenCalledWith("요약");
    });
  });

  // TC-CWD-8: sessionInit() 왕복 프레임 형식 — 기존 키 재등록 케이스
  it("TC-CWD-8: sessionInit() sends correct session.init frame", () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    void client.sessionInit("/my/project", "project:daily:cli:test");

    expect(sentFrames).toHaveLength(1);
    const frame = sentFrames[0] as Record<string, unknown>;
    expect(frame["type"]).toBe("req");
    expect(frame["method"]).toBe("session.init");
    expect(frame["params"]).toEqual({ sessionKey: "project:daily:cli:test", cwd: "/my/project", wantsMissed: true });
    // 답하지 않은 대기를 남기면 30초 뒤 시한 거절이 다른 테스트 파일 도중에 터진다 — 닫아서 조용히 치운다.
    client.close();
  });

  it("sessionInit() 키 생략 시 gateway가 해석한 sessionKey를 resolve", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const promise = client.sessionInit("/my/project");
    const frame = sentFrames[0] as Record<string, unknown>;
    expect(frame["params"]).toEqual({ cwd: "/my/project", wantsMissed: true });

    // gateway 응답 시뮬레이션
    getPendingRequests(client).get(frame["id"] as string)!({ ok: true, sessionKey: "project:daily:cli:main" });
    await expect(promise).resolves.toEqual({ sessionKey: "project:daily:cli:main" });
  });

  // TC-3.4: 서버가 audience를 실어 보내면 그대로 전달된다
  it("sessionInit() 응답의 신뢰 좌표를 함께 resolve", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const promise = client.sessionInit("/my/project");
    const frame = sentFrames[0] as Record<string, unknown>;
    getPendingRequests(client).get(frame["id"] as string)!({
        ok: true,
        sessionKey: "project:daily:cli:main",
        trust: { reach: "third-party", trust: "third-party" },
      });

    await expect(promise).resolves.toEqual({
      sessionKey: "project:daily:cli:main",
      trust: { reach: "third-party", trust: "third-party" },
    });
  });

  it("sessionInit() 응답의 missed를 그대로 resolve하고, 없으면 오류 없이 생략한다", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);
    const missed = {
      items: [{ kind: "cronResult", sessionKey: "project:daily:cli:main", text: "⏰ x", ts: 1 }],
      dropped: 2,
    };

    const withMissed = client.sessionInit("/p");
    getPendingRequests(client).get((sentFrames[0] as Record<string, unknown>)["id"] as string)!({
        ok: true,
        sessionKey: "project:daily:cli:main",
        missed,
      });
    await expect(withMissed).resolves.toEqual({ sessionKey: "project:daily:cli:main", missed });

    const without = client.sessionInit("/p");
    getPendingRequests(client).get((sentFrames[1] as Record<string, unknown>)["id"] as string)!({
        ok: true,
        sessionKey: "project:daily:cli:main",
      });
    await expect(without).resolves.not.toHaveProperty("missed");
  });

  // project-fs-boundary D-A6 — 서버가 알려준 작업 폴더를 그대로 전달한다.
  it("T-A55 sessionInit() 응답의 workspaceDir을 함께 resolve", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const promise = client.sessionInit("/somewhere/else");
    const frame = sentFrames[0] as Record<string, unknown>;
    getPendingRequests(client).get(frame["id"] as string)!({
        ok: true,
        sessionKey: "project:daily:cli:main",
        workspaceDir: "/home/u/.sponge/projects/daily",
      });

    await expect(promise).resolves.toEqual({
      sessionKey: "project:daily:cli:main",
      workspaceDir: "/home/u/.sponge/projects/daily",
    });
  });

  // T-195 — server response -> sessionInit -> applyRunningSystemJobs/applyCronJobs in one pass.
  it("T-195 sessionInit() 응답의 runningSystemJobs·cronJobs 가 apply 까지 닿는다", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const promise = client.sessionInit("/p");
    const frame = sentFrames[0] as Record<string, unknown>;
    getPendingRequests(client).get(frame["id"] as string)!({
      ok: true,
      sessionKey: "project:daily:cli:main",
      runningSystemJobs: [{ job: "distill", projectId: "daily" }],
      cronJobs: [{ jobId: "c1", running: false, nextRunAtMs: 5000 }],
    });
    const result = await promise;

    const setSystemJobs = vi.fn();
    const setCronJobs = vi.fn();
    applyRunningSystemJobs(result, { setSystemJobs });
    applyCronJobs(result, { setCronJobs });
    expect(setSystemJobs).toHaveBeenCalledTimes(1);
    expect(setSystemJobs).toHaveBeenCalledWith([{ job: "distill", projectId: "daily" }]);
    expect(setCronJobs).toHaveBeenCalledWith([{ jobId: "c1", running: false, nextRunAtMs: 5000 }]);
  });

  it("T-195 sessionInit() 빈 배열 스냅샷도 옮기고, 필드가 없으면 apply 가 목록을 건드리지 않는다", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const empty = client.sessionInit("/p");
    getPendingRequests(client).get((sentFrames[0] as Record<string, unknown>)["id"] as string)!({
      ok: true,
      sessionKey: "k",
      runningSystemJobs: [],
      cronJobs: [],
    });
    const emptyResult = await empty;
    expect(emptyResult.runningSystemJobs).toEqual([]);
    expect(emptyResult.cronJobs).toEqual([]);

    const absent = client.sessionInit("/p");
    getPendingRequests(client).get((sentFrames[1] as Record<string, unknown>)["id"] as string)!({
      ok: true,
      sessionKey: "k",
    });
    const absentResult = await absent;
    const setSystemJobs = vi.fn();
    const setCronJobs = vi.fn();
    applyRunningSystemJobs(absentResult, { setSystemJobs });
    applyCronJobs(absentResult, { setCronJobs });
    expect(setSystemJobs).not.toHaveBeenCalled();
    expect(setCronJobs).not.toHaveBeenCalled();
  });

  // TC-3.6: 파싱 실패해도 호출자 키가 있으면 연결을 끊지 않는다 (fail-soft)
  it("sessionInit() 응답이 스키마에 안 맞아도 호출자 키로 폴백", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const promise = client.sessionInit("/my/project", "project:daily:cli:test");
    const frame = sentFrames[0] as Record<string, unknown>;
    getPendingRequests(client).get(frame["id"] as string)!({ ok: true, trust: { reach: "third-party", trust: "third-party" } });

    // audience는 버려진다 — 검증을 통과하지 못한 payload를 부분 신뢰하지 않는다.
    await expect(promise).resolves.toEqual({ sessionKey: "project:daily:cli:test" });
  });

  // TC-3.7: 실패 응답은 기존대로 reject
  it("sessionInit() ok:false면 reason으로 reject", async () => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    const promise = client.sessionInit("/my/project");
    const frame = sentFrames[0] as Record<string, unknown>;
    getPendingRequests(client).get(frame["id"] as string)!({ ok: false, reason: "no project" });

    await expect(promise).rejects.toThrow("no project");
  });
});

describe("WsReplClient.sendMessage — defaultModel mismatch 차단 감지", () => {
  it("응답이 default-model-mismatch면 onDefaultModelMismatchBlocked 호출", () => {
    const onDefaultModelMismatchBlocked = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onDefaultModelMismatchBlocked });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.sendMessage("hello", "project:cli:abc");

    const frame = sentFrames[0] as { id: string };
    const resolver = getPendingRequests(client).get(frame.id);
    const profiles = [{ profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false }];
    resolver?.({
      ok: false,
      reason: "default-model-mismatch",
      savedProfileId: "anthropic/claude-sonnet-4-6-renamed",
      fallbackProfileId: "anthropic/claude-a",
      profiles,
    });

    expect(onDefaultModelMismatchBlocked).toHaveBeenCalledWith({
      savedProfileId: "anthropic/claude-sonnet-4-6-renamed",
      fallbackProfileId: "anthropic/claude-a",
      profiles,
      originalMessage: "hello",
    });
  });

  it("정상 accepted 응답이면 onDefaultModelMismatchBlocked 미호출", () => {
    const onDefaultModelMismatchBlocked = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onDefaultModelMismatchBlocked });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);

    client.sendMessage("hello", "project:cli:abc");

    const frame = sentFrames[0] as { id: string };
    const resolver = getPendingRequests(client).get(frame.id);
    resolver?.({ runId: "run-1", acceptedAt: "now", sessionId: "s1", sessionKey: "project:cli:abc", status: "accepted" });

    expect(onDefaultModelMismatchBlocked).not.toHaveBeenCalled();
  });
});

describe("T-423 WsReplClient.sendMessage — 지운 프로젝트 거부 응답", () => {
  function answer(payload: unknown) {
    const onNotice = vi.fn();
    const onDefaultModelMismatchBlocked = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onNotice, onDefaultModelMismatchBlocked });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);
    client.sendMessage("hello", "project:news:cli:main");
    const frame = sentFrames[0] as { id: string };
    getPendingRequests(client).get(frame.id)?.(payload);
    return { onNotice, onDefaultModelMismatchBlocked };
  }

  it("C14 reason=project-deleted 면 text 를 경고 알림으로 1회 보인다", () => {
    const text = "'news' 프로젝트는 삭제됐어요";
    const { onNotice, onDefaultModelMismatchBlocked } = answer({ ok: false, reason: "project-deleted", projectId: "news", text });

    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith("project-deleted", text, expect.objectContaining({ severity: "warning" }));
    expect(onDefaultModelMismatchBlocked).not.toHaveBeenCalled();
  });

  it("C15 accepted·default-model-mismatch 응답에는 그 알림이 없다", () => {
    const accepted = answer({ runId: "run-1", acceptedAt: "now", sessionId: "s1", sessionKey: "k", status: "accepted" });
    expect(accepted.onNotice).not.toHaveBeenCalled();

    const mismatch = answer({ ok: false, reason: "default-model-mismatch", savedProfileId: "a", fallbackProfileId: "b", profiles: [] });
    expect(mismatch.onNotice).not.toHaveBeenCalled();
    expect(mismatch.onDefaultModelMismatchBlocked).toHaveBeenCalledTimes(1);
  });
});

describe("T-430 WsReplClient.sendMessage — run 없는 거부를 보낸 쪽에 알린다 (onRejected)", () => {
  function answer(payload: unknown, withHooks = true) {
    const order: string[] = [];
    const onNotice = vi.fn(() => order.push("onNotice"));
    const onDefaultModelMismatchBlocked = vi.fn(() => order.push("onDefaultModelMismatchBlocked"));
    const onNotSent = vi.fn(() => order.push("onNotSent"));
    const onRejected = vi.fn((reason: string) => order.push(`onRejected(${reason})`));
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onNotice, onDefaultModelMismatchBlocked });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);
    if (withHooks) client.sendMessage("hello", "project:news:cli:main", undefined, onNotSent, onRejected);
    else client.sendMessage("hello", "project:news:cli:main");
    const frame = sentFrames[0] as { id: string };
    getPendingRequests(client).get(frame.id)?.(payload);
    return { order, onNotice, onDefaultModelMismatchBlocked, onNotSent, onRejected };
  }

  it("A1 project-deleted 는 onRejected 가 경고 알림보다 먼저 불린다 (사용자 줄 → 그 아래 경고)", () => {
    const r = answer({ ok: false, reason: "project-deleted", projectId: "news", text: "삭제됐어요" });
    expect(r.order).toEqual(["onRejected(project-deleted)", "onNotice"]);
  });

  it("T-2233 N7 skill-turned-off 는 onRejected 뒤에 그 문장을 경고로 한 번만 보인다", () => {
    const text = "'weather' 스킬은 꺼져 있어요 — /skills on weather";
    const r = answer({ ok: false, reason: "skill-turned-off", name: "weather", text });
    expect(r.order).toEqual(["onRejected(skill-turned-off)", "onNotice"]);
    expect(r.onNotice).toHaveBeenCalledWith("skill-turned-off", text, expect.objectContaining({ severity: "warning" }));
  });

  it("A2 default-model-mismatch 는 모델 불일치 콜백 뒤에 onRejected 가 불린다", () => {
    const r = answer({ ok: false, reason: "default-model-mismatch", savedProfileId: "a", fallbackProfileId: "b", profiles: [] });
    expect(r.order).toEqual(["onDefaultModelMismatchBlocked", "onRejected(default-model-mismatch)"]);
  });

  it("A3 정상 수락 응답에는 onRejected·onNotSent 가 없다", () => {
    const r = answer({ runId: "run-1", acceptedAt: "now", sessionId: "s1", sessionKey: "k", status: "accepted" });
    expect(r.onRejected).not.toHaveBeenCalled();
    expect(r.onNotSent).not.toHaveBeenCalled();
  });

  it("A4 onRejected 를 주지 않아도 두 거부는 예외 없이 기존 알림·콜백만 낸다", () => {
    const deleted = answer({ ok: false, reason: "project-deleted", projectId: "news", text: "삭제됐어요" }, false);
    expect(deleted.order).toEqual(["onNotice"]);
    const mismatch = answer({ ok: false, reason: "default-model-mismatch", savedProfileId: "a", fallbackProfileId: "b", profiles: [] }, false);
    expect(mismatch.order).toEqual(["onDefaultModelMismatchBlocked"]);
  });
});

describe("T-465 WsReplClient.sendMessage — chat.send 의 RPC 오류 응답", () => {
  const ERROR = { code: "INVALID_REQUEST", message: "ZZ_INTERNAL_DETAIL invalid chat.send params" };

  /** 응답을 실제 경로(오류 응답 프레임 → handleFrame)로 넣는다. */
  function answer(frame: { ok: true; payload: unknown } | { ok: false; error: unknown }, opts: { hooks?: boolean; logger?: boolean } = {}) {
    const { hooks = true, logger = false } = opts;
    const order: string[] = [];
    const onNotice = vi.fn(() => order.push("onNotice"));
    const onDefaultModelMismatchBlocked = vi.fn(() => order.push("onDefaultModelMismatchBlocked"));
    const onNotSent = vi.fn(() => order.push("onNotSent"));
    const onRejected = vi.fn((reason: string) => order.push(`onRejected(${reason})`));
    const warn = vi.fn();
    const client = new WsReplClient({ locale: "ko" });
    setCallbacks(client, { onNotice, onDefaultModelMismatchBlocked });
    if (logger) (client as unknown as { logger: unknown }).logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);
    if (hooks) client.sendMessage("hello", "project:news:cli:main", undefined, onNotSent, onRejected);
    else client.sendMessage("hello", "project:news:cli:main");
    const { id } = sentFrames[0] as { id: string };
    getHandleFrame(client)({ type: "res", id, ...frame }, makeCbs());
    return { order, onNotice, onNotSent, onRejected, warn };
  }

  it("W1 onRejected(rpc-error) 가 경고 알림(chat-send-failed, warning)보다 먼저 1회씩 불린다", () => {
    const r = answer({ ok: false, error: ERROR });
    expect(r.order).toEqual(["onRejected(rpc-error)", "onNotice"]);
    expect(r.onNotice).toHaveBeenCalledWith("chat-send-failed", expect.any(String), expect.objectContaining({ severity: "warning" }));
    expect(r.onNotSent).not.toHaveBeenCalled();
  });

  it("W2 경고는 설정 언어 문구 그대로이고 오류 내용은 화면이 아니라 로그에 남는다", () => {
    const r = answer({ ok: false, error: ERROR }, { logger: true });
    const shown = (r.onNotice.mock.calls[0] as unknown[])[1] as string;
    expect(shown).toBe(cliText("ko").connection.messageFailed);
    expect(shown).not.toContain("ZZ_INTERNAL_DETAIL");
    expect(shown).not.toContain(ERROR.code);
    expect(r.warn).toHaveBeenCalledTimes(1);
    expect(r.warn).toHaveBeenCalledWith("cli.chat_send.rpc_error", { code: ERROR.code, message: ERROR.message });
  });

  it("W3 수락·project-deleted·default-model-mismatch 응답에는 chat-send-failed 도 onRejected(rpc-error) 도 없다", () => {
    const payloads = [
      { runId: "run-1", acceptedAt: "now", sessionId: "s1", sessionKey: "k", status: "accepted" },
      { ok: false, reason: "project-deleted", projectId: "news", text: "삭제됐어요" },
      { ok: false, reason: "default-model-mismatch", savedProfileId: "a", fallbackProfileId: "b", profiles: [] },
    ];
    for (const payload of payloads) {
      const r = answer({ ok: true, payload });
      expect(r.onNotice.mock.calls.map((c) => (c as unknown[])[0])).not.toContain("chat-send-failed");
      expect(r.onRejected).not.toHaveBeenCalledWith("rpc-error");
    }
  });

  it("W4 onRejected 를 주지 않아도 예외 없이 경고 알림만 1회 낸다", () => {
    const r = answer({ ok: false, error: ERROR }, { hooks: false });
    expect(r.order).toEqual(["onNotice"]);
  });

  it("W5 로거가 없어도(생산 경로) 예외 없이 경고 알림 1회", () => {
    const r = answer({ ok: false, error: ERROR }, { logger: false });
    expect(r.onNotice).toHaveBeenCalledTimes(1);
  });
});

/**
 * TC-04 — run.completed payload 파싱.
 *
 * payload는 프로세스 경계를 넘어온 외부 입력이라 contracts에서 검증한다. 검증에
 * 실패해도 run 종료 처리(onRunEnd·onThinkingDone)는 반드시 계속되어야 한다 —
 * 이벤트 하나를 못 읽었다고 CLI가 "실행 중" 상태에 갇히면 훨씬 나쁘다.
 */
describe("handleFrame — run.completed 파싱", () => {
  function completedFrame(data: unknown): Record<string, unknown> {
    return {
      type: "event",
      event: "agent",
      payload: { stream: "run.completed", runId: "r1", data },
    };
  }

  const VALID = {
    phase: "complete",
    attempt: 2,
    model: "gpt-5",
    sessionTotalInput: 100,
    sessionTotalOutput: 50,
    contextOccupiedTokens: 0,
  };

  it("TC-04-1: 정상 payload는 검증을 통과해 summary로 전달된다", () => {
    const client = new WsReplClient({ locale: "ko" });
    const cbs = makeCbs();
    getHandleFrame(client)(completedFrame(VALID), cbs);

    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "completed", VALID);
  });

  it("V2 대체 모델이 답했다는 표시가 summary 에 담긴다 (T-2408)", () => {
    const client = new WsReplClient({ locale: "ko" });
    const cbs = makeCbs();
    getHandleFrame(client)(completedFrame({ ...VALID, attempt: 1, substituted: true }), cbs);

    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "completed", expect.objectContaining({ model: "gpt-5", substituted: true }));
  });

  it("TC-04-2: 스키마 위반 payload는 undefined로 넘어가되 onRunEnd는 호출된다", () => {
    const client = new WsReplClient({ locale: "ko" });
    const cbs = makeCbs();
    getHandleFrame(client)(completedFrame({ phase: "complete", attempt: 0 }), cbs);

    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "completed", undefined);
  });

  it("TC-04-3: data가 없어도 run 종료 처리는 계속된다", () => {
    const client = new WsReplClient({ locale: "ko" });
    const cbs = makeCbs();
    getHandleFrame(client)(completedFrame(undefined), cbs);

    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "completed", undefined);
  });

});

// ---------------------------------------------------------------------------
// 이벤트 payload 검증 (2026-08-20)
//
// WS 프레임은 프로세스 경계를 넘어온 외부 입력이라 contracts에서 검증한다.
// 가장 중요한 규칙은 C-1이다 — payload 검증 실패가 **수명주기 전이를 막아서는 안 된다.**
// payload를 못 읽은 것과 run이 끝나지 않은 것은 다른 사건이며, 후자로 오해하면
// CLI 스피너가 영원히 돈다.
// ---------------------------------------------------------------------------

describe("WsReplClient — 이벤트 payload 검증", () => {
  function agentFrame(stream: string, data: unknown, runId = "r1"): Record<string, unknown> {
    return { type: "event", event: "agent", payload: { stream, runId, data } };
  }

  function newClient() {
    const client = new WsReplClient({ locale: "ko" });
    return { client, handleFrame: getHandleFrame(client) };
  }

  it("P-4 notice 프레임의 severity·toolResultText 가 onNotice 의 세 번째 인자로 간다", () => {
    const { handleFrame } = newClient();
    const onNotice = vi.fn();
    handleFrame(agentFrame("notice", { kind: "k", message: "m", toolResultText: "X\nY", severity: "info" }), makeCbs({ onNotice }));
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith("k", "m", { toolResultText: "X\nY", severity: "info" });
  });

  it("P-5 필드 없는 notice 는 두 필드 없이 전달되고, 틀린 severity 는 전달되지 않는다", () => {
    const { handleFrame } = newClient();
    const onNotice = vi.fn();
    const cbs = makeCbs({ onNotice });
    handleFrame(agentFrame("notice", { kind: "k", message: "m" }), cbs);
    const options = onNotice.mock.calls[0]![2] as { severity?: string; toolResultText?: string } | undefined;
    expect(onNotice.mock.calls[0]!.slice(0, 2)).toEqual(["k", "m"]);
    expect(options?.severity).toBeUndefined();
    expect(options?.toolResultText).toBeUndefined();

    handleFrame(agentFrame("notice", { kind: "k", message: "m", severity: "error" }), cbs);
    expect(onNotice).toHaveBeenCalledTimes(1);
  });

  // ── C-1: 종료 stream은 검증 실패에도 반드시 전이한다 (AC-7) ──────────────────

  it("A-03: run.aborted + 잘못된 payload → onRunEnd가 여전히 호출된다", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    handleFrame(agentFrame("run.aborted", "garbage"), cbs);
    expect(cbs.onRunEnd).toHaveBeenCalledWith("r1", "aborted");
  });

  it("A-04: 종료 시 chunkBuffers가 정리된다 (검증 실패해도)", () => {
    const { client, handleFrame } = newClient();
    const cbs = makeCbs();
    handleFrame(agentFrame("chunk", { delta: "hi" }), cbs);
    handleFrame(agentFrame("run.completed", {}), cbs);

    const buffers = (client as unknown as { runs: { chunkBuffers: Map<string, string> } }).runs.chunkBuffers;
    expect(buffers.has("r1")).toBe(false);
  });

  // ── 검증 통과·드롭 ────────────────────────────────────────────────────────

  it("A-06: 잘못된 chunk는 드롭되고, 이후 정상 chunk는 정상 처리된다", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    handleFrame(agentFrame("chunk", { delta: 123 }), cbs);
    expect(cbs.onChunk).not.toHaveBeenCalled();

    handleFrame(agentFrame("chunk", { delta: "ok" }), cbs);
    expect(cbs.onChunk).toHaveBeenCalledWith("ok", "ok");
  });

  it("A-08: toolName 없는 tool.start는 드롭된다", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    handleFrame(agentFrame("tool.start", { toolUseId: "t1" }), cbs);
    expect(cbs.onToolStart).not.toHaveBeenCalled();
  });

  it("A-08b: tool.done의 isError가 boolean이 아니면 드롭된다", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    handleFrame(agentFrame("tool.done", { toolUseId: "t1", isError: "true" }), cbs);
    expect(cbs.onToolDone).not.toHaveBeenCalled();
  });

  // ── 전방 호환 ─────────────────────────────────────────────────────────────

  it("A-09: 미지 stream은 조용히 무시된다 (예외 없음)", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    expect(() => handleFrame(agentFrame("future.stream", { anything: 1 }), cbs)).not.toThrow();
    expect(cbs.onChunk).not.toHaveBeenCalled();
    expect(cbs.onRunEnd).not.toHaveBeenCalled();
  });

  it("A-10: 소비자가 없는 lifecycle stream은 무시된다", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    expect(() =>
      handleFrame(agentFrame("lifecycle", { phase: "attempt.start", attempt: 1, model: "m" }), cbs),
    ).not.toThrow();
    expect(cbs.onRunStart).not.toHaveBeenCalled();
  });

  it("A-10b: 미지 필드가 붙은 payload도 통과한다 (전방 호환)", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    handleFrame(agentFrame("chunk", { delta: "x", serverAddedField: 42 }), cbs);
    expect(cbs.onChunk).toHaveBeenCalledWith("x", "x");
  });

  it("A-10c: 어떤 잘못된 payload에도 던지지 않는다", () => {
    const { handleFrame } = newClient();
    const cbs = makeCbs();
    const streams = ["chunk", "thinking", "assistant", "tool.start", "tool.done", "compaction", "notice",
                     "run.started", "run.completed", "run.failed", "run.aborted"];
    for (const stream of streams) {
      for (const bad of [null, undefined, "str", 42, [], { nope: true }]) {
        expect(() => handleFrame(agentFrame(stream, bad), cbs)).not.toThrow();
      }
    }
  });
});

describe("T-2419 WsReplClient.sendMessage — models 칸", () => {
  it.each([["모델 없음", undefined], ["모델 있음", "m1"]] as const)("WC1 %s", (_name, model) => {
    const client = new WsReplClient({ locale: "ko" });
    const sentFrames: unknown[] = [];
    mockSendFrame(client, sentFrames);
    client.sendMessage("hello", "project:news:cli:main", model);
    const { params } = sentFrames[0] as { params: Record<string, unknown> };
    expect(params).toEqual({ sessionKey: "project:news:cli:main", message: "hello", ...(model === undefined ? {} : { models: [model] }) });
    expect("models" in params).toBe(model !== undefined);
  });
});
