/**
 * Telegram 테스트용 — 케이스가 넘기는 보관함 가짜(`takeMissed`·`putBackMissed`)를 실제 전달 절차
 * (`createMissedDelivery`)의 inbox 로 잇는다. 채널은 이제 보관함을 직접 꺼내지 않고 주입된 `deliverMissed` 만 부른다(T-1240).
 * `takeMissed` 가 없으면 전달도 주입하지 않는다(보관함이 없는 조립).
 */
import { createMissedDelivery } from "../../src/app/projects/missed-delivery.js";
import type { MissedNotifications } from "../../src/contracts/gateway/missed-notifications.js";
import type { DeliverMissed } from "../../src/contracts/projects/missed-delivery.js";
import { missedMessage } from "../../src/adapters/channels/telegram/missed-results.js";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { CommandLaneRegistry } from "../../src/core/concurrency/command-lane.js";

export type MissedInboxFakes = {
  takeMissed?: ((projectId: string) => MissedNotifications | undefined) | undefined;
  putBackMissed?: ((projectId: string, missed: MissedNotifications) => boolean) | undefined;
};

export function deliveryFromFakes(fakes: MissedInboxFakes): DeliverMissed | undefined {
  const { takeMissed, putBackMissed } = fakes;
  if (!takeMissed) return undefined;
  return createMissedDelivery(
    { take: takeMissed, putBack: putBackMissed ?? (() => false), confirmTaken: () => {} },
    new CommandLaneRegistry(),
  );
}

/** 보관분을 보여 주는 한국어 메시지의 글 전체 — 나누기 전, 서식을 입히기 전. */
export function missedText(missed: MissedNotifications): string {
  const message = missedMessage(missed, (file) => ({ ok: true, file }), telegramText("ko").project);
  return (message?.segments ?? []).map((segment) => segment.text).join("");
}
