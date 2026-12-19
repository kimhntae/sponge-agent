/**
 * T-554 T18 — 스트림 텍스트 누적의 원본은 ws 클라이언트의 run 별 버퍼 하나다.
 * InkRenderer 는 받은 `fullText` 를 그대로 화면(`chunk` 이벤트)에 싣고, 따로 누적하지 않는다.
 * 실제 WsReplClient 프레임 처리 → 실제 InkRenderer 로 잇고, Ink 의 `render` 만 막는다(터미널에 그리지 않게).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: vi.fn(() => ({ unmount: vi.fn(), rerender: vi.fn(), clear: vi.fn(), cleanup: vi.fn(), waitUntilExit: () => Promise.resolve() })),
  };
});

import { EventEmitter } from "node:events";
import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Frame = Record<string, unknown>;
const noop = (): void => {};
const COMPLETED = { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 };

function setup() {
  const renderer = new InkRenderer({
    onInput: vi.fn(), onPermissionRespond: noop, onFetchModels: noop, onSetModel: noop, onAbort: noop,
    onShellCommand: noop, onExit: noop, locale: "ko",
  });
  const screen: Array<[string, string]> = [];
  (renderer as unknown as { emitter: EventEmitter }).emitter.on("chunk", (delta: string, fullText: string) => {
    screen.push([delta, fullText]);
  });
  const restarts: string[] = [];
  (renderer as unknown as { emitter: EventEmitter }).emitter.on("attemptRestart", (runId: string) => {
    restarts.push(runId);
  });

  const client = new WsReplClient({ locale: "ko" });
  const sent: Frame[] = [];
  (client as unknown as { sendFrame: (f: unknown) => boolean }).sendFrame = (f) => {
    sent.push(f as Frame);
    return true;
  };
  const passed: Array<[string, string]> = [];
  // The same wiring as the CLI entry: the client's per-run fullText goes straight to the renderer.
  const cbs: Partial<WsReplClientCallbacks> = {
    onConnected: noop,
    onRunStart: (runId) => renderer.onRunStart(runId),
    onForeignRunStart: (runId, input) => renderer.onForeignRunStart(runId, input),
    onChunk: (delta, fullText) => {
      passed.push([delta, fullText]);
      renderer.onChunk(delta, fullText);
    },
    onAttemptRestart: (runId) => renderer.onAttemptRestart(runId),
    onToolStart: noop, onToolDone: noop,
    onRunEnd: (runId, status, summary, error) => renderer.onRunEnd(runId, status, summary, error),
    onPermissionChallenge: noop, onError: noop, onClose: noop,
  };
  (client as unknown as { callbacks: Partial<WsReplClientCallbacks> }).callbacks = cbs;
  const agent = (runId: string, stream: string, data?: unknown) =>
    (client as unknown as { handleFrame: (f: Frame, cb: unknown) => void }).handleFrame.call(
      client, { type: "event", event: "agent", payload: { stream, runId, data } }, cbs,
    );
  const sendAndAccept = (runId: string) => {
    client.sendMessage("내 말", "project:p1:cli:main");
    const req = sent.filter((f) => f["method"] === "chat.send").at(-1)!;
    pendingOf(client).get(req["id"] as string)!({ runId, status: "accepted" });
  };
  return { renderer, screen, passed, restarts, agent, sendAndAccept };
}

describe("InkRenderer — 새 시도 시작 (T-1282)", () => {
  it("T-1282 attempt.start attempt=2 는 attemptRestart 로 화면에 전달되고 다음 chunk 는 새 시도 글만 싣는다", () => {
    const { renderer, screen, restarts, agent, sendAndAccept } = setup();
    try {
      sendAndAccept("rA");
      agent("rA", "run.started", { phase: "started" });
      agent("rA", "lifecycle", { phase: "attempt.start", attempt: 1, model: "m1" });
      agent("rA", "chunk", { delta: "옛" });
      agent("rA", "lifecycle", { phase: "attempt.start", attempt: 2, model: "m2" });
      agent("rA", "chunk", { delta: "새" });
      expect(restarts).toEqual(["rA"]);
      expect(screen).toEqual([["옛", "옛"], ["새", "새"]]);
    } finally {
      renderer.stop();
    }
  });
});

describe("InkRenderer — chunk 텍스트는 ws 클라이언트가 넘긴 run 별 fullText 그대로 (T-554 T18)", () => {
  it("T18 C14 run A 조각 2개 → A 종료 → run B 조각 1개: B 의 첫 조각에 A 텍스트가 없다", () => {
    const { renderer, screen, passed, agent, sendAndAccept } = setup();
    try {
      sendAndAccept("rA");
      agent("rA", "run.started", { phase: "started" });
      agent("rA", "chunk", { delta: "에이" });
      agent("rA", "chunk", { delta: "-끝" });
      agent("rA", "run.completed", COMPLETED);
      agent("rB", "run.started", { phase: "started", input: "남의 말" });
      agent("rB", "chunk", { delta: "비" });

      expect(screen).toEqual([["에이", "에이"], ["-끝", "에이-끝"], ["비", "비"]]);
      expect(screen[2]![1]).not.toContain("에이");
      // Every screen chunk carries exactly the fullText the ws client passed.
      expect(screen).toEqual(passed);
    } finally {
      renderer.stop();
    }
  });

  it("T18 비스트리밍 폴백(assistant 전문)도 ws 가 넘긴 텍스트 그대로 실린다", () => {
    const { renderer, screen, passed, agent, sendAndAccept } = setup();
    try {
      sendAndAccept("rA");
      agent("rA", "run.started", { phase: "started" });
      agent("rA", "chunk", { delta: "앞" });
      agent("rA", "run.completed", COMPLETED);
      sendAndAccept("rB");
      agent("rB", "run.started", { phase: "started" });
      agent("rB", "assistant", { phase: "message", attempt: 1, model: "m", text: "전문" });

      expect(screen).toEqual([["앞", "앞"], ["전문", "전문"]]);
      expect(screen).toEqual(passed);
    } finally {
      renderer.stop();
    }
  });
});
