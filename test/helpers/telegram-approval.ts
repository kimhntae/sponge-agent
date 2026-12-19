/**
 * 테스트에서 Telegram 채팅(·토픽)의 세션으로 승인을 묻는다 — 운영 경로와 같은 입구다: 승인 라우터
 * (`createApprovalRouter`)가 창구 `requestApprovalForSession` 를 부르고, 마감(120초)은 라우터가 든다(T-298).
 *
 * 세션 키는 테스트가 정한다: 바인딩된 프로젝트가 있으면 `project` 로 넘긴다(없으면 기본 프로젝트).
 */
import type { ApprovalRequest, ApprovalResult } from "../../src/contracts/security/approval.js";
import type { TelegramChannelAdapter } from "../../src/adapters/channels/telegram/adapter.js";
import { createApprovalRouter } from "../../src/app/security/approval-router.js";
import { chatIdToSessionKey } from "../../src/adapters/channels/telegram/session-key.js";

export function askApproval(
  adapter: TelegramChannelAdapter,
  chatId: number,
  request: ApprovalRequest,
  topicId?: number,
  project?: string,
): Promise<ApprovalResult> {
  const sessionKey = chatIdToSessionKey(chatId, project, topicId);
  let asked = false;
  const router = createApprovalRouter({
    surfaces: [
      (r, ctx, signal) => {
        const pending = adapter.requestApprovalForSession(ctx.sessionKey, r, signal);
        asked = pending !== undefined;
        return pending;
      },
    ],
  });
  const answer = router.request(request, { sessionKey, channelType: "telegram" });
  if (!asked) throw new Error(`not a Telegram session key: ${sessionKey}`);
  return answer;
}
