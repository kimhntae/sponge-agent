/**
 * 텔레그램 세션 키 판정 표 (T-065).
 *
 * 한 표를 세 곳이 돈다 — 채널 소유(`parseTelegramTarget`·`ownsSessionKey`), 일일 로그 라벨,
 * 받는 곳 추정(`inferDeliveryTarget`). 같은 키에 세 곳이 다른 답을 내면 안 된다.
 *
 * 규칙: rest 전체가 `tg:<정수>` 또는 `tg:<정수>:topic:<양의 정수>` 일 때만 텔레그램.
 * 텔레그램이 아닌 키의 로그 라벨은 rest 첫 조각(`cli`·그 밖은 그대로·빈 것은 `ws`).
 */
import type { TelegramTarget } from "../../src/adapters/channels/telegram/session-key.js";

export type TelegramKeyRow = {
  readonly id: string;
  readonly key: string;
  /** `parseTelegramTarget` 의 기대값. undefined 면 텔레그램 키가 아니다. */
  readonly target: TelegramTarget | undefined;
  /** 일일 로그 라벨. 텔레그램 키는 텔레그램 기술자의 label. */
  readonly label: string;
};

export const TELEGRAM_KEY_TABLE: readonly TelegramKeyRow[] = [
  // 텔레그램 — 실데이터 모양(개인·그룹·토픽)
  { id: "T1", key: "project:daily:tg:123", target: { chatId: 123 }, label: "telegram" },
  { id: "T2", key: "project:daily:tg:-100123:topic:5", target: { chatId: -100123, topicId: 5 }, label: "telegram" },
  { id: "T3", key: "project:daily:tg:-100123", target: { chatId: -100123 }, label: "telegram" },
  // 빈 조각 — parseProjectSessionKey 가 rest 를 `tg:1` 로 잇는다
  { id: "E1", key: "project:daily::tg:1", target: { chatId: 1 }, label: "telegram" },
  // 텔레그램 아님 — 지금까지 어디든 `tg`·`:tg:` 로 텔레그램 판정이던 키
  { id: "N1", key: "project:tg:cli:main", target: undefined, label: "cli" },
  { id: "N2", key: "project:tg:5", target: undefined, label: "5" },
  { id: "N3", key: "project:daily:work:tg:123", target: undefined, label: "work" },
  { id: "N4", key: "project:daily:tg:abc", target: undefined, label: "tg" },
  { id: "N5", key: "project:daily:tg:1:topic:0", target: undefined, label: "tg" },
  { id: "N6", key: "project:daily:tg:1:x", target: undefined, label: "tg" },
  { id: "N7", key: "project:daily:tg:1:topic:abc", target: undefined, label: "tg" },
  { id: "N8", key: "tg:123", target: undefined, label: "cli" },
  // 다른 채널
  { id: "C1", key: "project:daily:cli:main", target: undefined, label: "cli" },
  { id: "C2", key: "project:daily:cron:j1", target: undefined, label: "cron" },
];
