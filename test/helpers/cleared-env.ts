/**
 * 실제 Gateway 를 띄우는 시험이 지우는 환경 변수 이름 — 목록은 이 한 벌뿐이다.
 *
 * Gateway 조립을 읽는 `gateway-boot.ts` 와 떼어 둔다: launchd 시험 도우미(`test/launchd/service-harness.ts`)는 이 이름만 필요하고,
 * 막음은 import 를 다 읽은 뒤에 선다 — 조립까지 읽으면 막음 하나를 확인하는 관문이 제품 전체를 변환한다(T-2165). 무거운 import 를 더하지 않는다.
 */
import { GATEWAY_SERVICE_ENV } from "../../src/core/daemon/service-definition.js";

/** 이 값이 남아 있으면 provider·Telegram이 붙거나 연결 인증이 달라져 기계마다 결과가 갈린다. */
export const CLEARED_ENV = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "CLAUDE_CODE_PROVIDER",
  "SPONGE_HOST",
  "SPONGE_GATEWAY_TOKEN",
  GATEWAY_SERVICE_ENV,
];
