/**
 * WsReplClient 테스트 공용 — 대기 중인 요청에 응답을 넣는다.
 *
 * 응답은 실제 경로(응답 프레임 → `handleFrame`)로 넣는다. 내부 대기 표의 모양에 기대지 않으므로
 * 대기 처리 방식이 바뀌어도 테스트가 따라 바뀌지 않는다. `get(id)` 은 그 id 가 아직 대기 중일 때만
 * 응답 함수를 돌려준다(이미 끝난 요청이면 undefined — 예전 `pendingRequests.get` 과 같은 뜻).
 */
import type { WsReplClient } from "../../../../src/adapters/channels/cli/ws-repl-client.js";

type Inner = {
  rpc: { has(id: string): boolean; readonly size: number };
  handleFrame: (frame: Record<string, unknown>, cb: unknown) => void;
};

export type PendingView = {
  get(id: string): ((payload: unknown) => void) | undefined;
  readonly size: number;
};

export function pendingOf(client: WsReplClient): PendingView {
  const inner = client as unknown as Inner;
  return {
    get: (id) =>
      inner.rpc.has(id)
        ? (payload: unknown) => inner.handleFrame.call(client, { type: "res", id, ok: true, payload }, {})
        : undefined,
    get size() {
      return inner.rpc.size;
    },
  };
}
