/**
 * T-2395 §5 WS — `chat.send` 에 사진을 싣고, 받은 장수에 따라 알린다.
 */
import { describe, expect, it, vi } from "vitest";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import type { Outgoing } from "../../../../src/adapters/channels/cli/outgoing.js";
import { WsReplClient, type WsReplClientCallbacks } from "../../../../src/adapters/channels/cli/ws-repl-client.js";
import { png } from "../../../helpers/photo-bytes.js";
import { pendingOf } from "./ws-repl-client-harness.js";

type Inner = { callbacks: Partial<WsReplClientCallbacks>; sendFrame: (f: unknown) => unknown; handleFrame: (f: unknown, cb: unknown) => void };
type Frame = { id: string; params: Record<string, unknown> };

const KEY = "project:a:cli:main";
const TEXT = cliText("ko").connection;
const bytes = png("ws");
const MESSAGE: Outgoing = { text: "봐", shown: "[사진 1장] 봐", pictures: [{ mimeType: "image/png", data: bytes.toString("base64") }] };
const WARNING = { severity: "warning" };

function send(message: Outgoing) {
  const onNotice = vi.fn();
  const onRejected = vi.fn();
  const client = new WsReplClient({ locale: "ko" });
  const inner = client as unknown as Inner;
  inner.callbacks = { onNotice } as unknown as Partial<WsReplClientCallbacks>;
  const sent: Frame[] = [];
  inner.sendFrame = (f) => sent.push(f as Frame);
  client.sendMessage(message, KEY, undefined, undefined, onRejected);
  const answer = (payload: unknown) => pendingOf(client).get(sent[0]!.id)?.(payload);
  return { client, inner, sent, onNotice, onRejected, answer };
}

describe("WsReplClient 사진 (T-2395)", () => {
  it("WS1 message 는 표시 없는 글, pictures 는 바이트 그대로의 base64", () => {
    const { sent } = send(MESSAGE);
    expect(sent[0]!.params).toMatchObject({ message: "봐", pictures: [{ mimeType: "image/png" }] });
    const [picture] = sent[0]!.params["pictures"] as { data: string }[];
    expect(Buffer.from(picture!.data, "base64")).toEqual(bytes);
    expect(picture!.data).not.toMatch(/^data:|\s/);
  });

  it("WS2 글자열 메시지에는 pictures 키가 없다", () => {
    expect(send("글").sent[0]!.params).not.toHaveProperty("pictures");
  });

  it.each([
    ["WS3 옛 Gateway", { runId: "r" }, [["pictures-not-delivered", TEXT.picturesNotDelivered, WARNING]]],
    ["WS4 받은 장수 0", { runId: "r", pictures: 0 }, [["pictures-owner-only", TEXT.picturesOwnerOnly, WARNING]]],
    ["WS5 다 받음", { runId: "r", pictures: 1 }, []],
  ])("%s", (_name, payload, notices) => {
    const { answer, onNotice } = send(MESSAGE);
    answer(payload);
    expect(onNotice.mock.calls).toEqual(notices);
  });

  it("WS5 글만 보낸 답에는 알림이 없다", () => {
    const { answer, onNotice } = send("글");
    answer({ runId: "r" });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("WS6 pictures-owner-only 거절은 Gateway 문장을 그대로 보인다", () => {
    const { answer, onNotice, onRejected } = send(MESSAGE);
    answer({ ok: false, reason: "pictures-owner-only", text: "소유자만" });
    expect(onRejected.mock.calls).toEqual([["pictures-owner-only"]]);
    expect(onNotice.mock.calls).toEqual([["pictures-owner-only", "소유자만", WARNING]]);
  });

  it("WS7 옛 Gateway 의 오류 응답은 보이고 대기 줄이 닫힌다", () => {
    const { inner, sent, onNotice, onRejected } = send(MESSAGE);
    inner.handleFrame({ type: "res", id: sent[0]!.id, ok: false, error: { code: "INVALID_REQUEST", message: "message required" } }, {});
    expect(onRejected).toHaveBeenCalledWith("rpc-error");
    expect(onNotice).toHaveBeenCalledWith("chat-send-failed", TEXT.messageFailed, WARNING);
  });
});
