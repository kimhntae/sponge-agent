/** T-2342 — 채팅 화면의 "떴다"와 "준비됐다". 화면 글은 글자 그대로 적는다: 제품 문구가 바뀌면 여기서 드러난다. */
import { describe, expect, it } from "vitest";
import { CHAT_INPUT_LINE, CHAT_READY } from "./chat-screen.js";

const RULE = "─".repeat(40);
const screen = (...lines: string[]): string => lines.join("\n");
/** 실패 기록에 남은 화면 — 연결 전에 입력줄만 그려졌다. */
const NOT_CONNECTED = screen("선택 (기본 1): 1", "[sponge] Gateway 시작 중...", RULE, "❯", RULE, "  cc-sonnet · tokens: N/A", "");

describe("채팅 화면 준비 규칙", () => {
  it.each([
    ["연결 전 화면", NOT_CONNECTED],
    ["작업 폴더 없이 먼저 찍힌 배너", screen("🧽 sponge  v0.1.3", "모델: cc-sonnet", "[sponge] Gateway 시작함 (세션 모드)", RULE, "❯", RULE)],
    ["입력줄이 작업 폴더 줄 위에만 있다", screen("❯ 안녕", "작업 폴더: ~/.sponge/projects/daily", RULE)],
  ])("%s 은 준비가 아니다", (_name, text) => {
    expect(text).not.toMatch(CHAT_READY);
  });

  it.each([
    ["배너의 작업 폴더 줄", screen("🧽 sponge  v0.1.3", "작업 폴더: /x", "/help · /exit", "", "[sponge] Gateway 시작함 (세션 모드)", "", RULE, "❯", RULE)],
    ["다음 줄로 접힌 긴 경로", screen("  작업 폴더: /var/folders/0h/8n05jpcj22x526z3l90kjnl80000gn/T/sponge-", "lifecycle-data-8rvLnu/projects/daily", RULE, "❯", RULE)],
    ["배너보다 늦게 온 작업 폴더 줄", screen("모델: cc-sonnet", "[sponge] Gateway 시작함 (세션 모드)", "작업 폴더: /x", RULE, "❯", RULE)],
  ])("%s 아래에 입력줄이 있으면 준비다", (_name, text) => {
    expect(text).toMatch(CHAT_READY);
  });

  it("입력줄 규칙은 연결 전 화면에도 맞고, 입력줄이 없는 화면에는 맞지 않는다", () => {
    expect(NOT_CONNECTED).toMatch(CHAT_INPUT_LINE);
    expect(screen("선택 (기본 1): 1", "[sponge] Gateway 시작 중...")).not.toMatch(CHAT_INPUT_LINE);
  });
});
