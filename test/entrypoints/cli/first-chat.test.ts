/** T-2097 — 첫 채팅 표시는 `sponge chat` 이 CLI 자식에게 환경 변수 하나로 넘기고, 자식은 한 번 읽고 지운다. */
import { describe, expect, it } from "vitest";
import { FIRST_CHAT_ENV, takeFirstChat, withFirstChat } from "../../../src/entrypoints/cli/first-chat.js";

describe("첫 채팅 표시", () => {
  it("첫 채팅이면 표시를 더하고, 아니면 받은 env 그대로다", () => {
    const env = { PATH: "/bin" };
    expect(withFirstChat(env, true)).toEqual({ PATH: "/bin", [FIRST_CHAT_ENV]: "1" });
    expect(withFirstChat(env, false)).toBe(env);
    expect(env).not.toHaveProperty(FIRST_CHAT_ENV);
  });

  it("읽으면 지운다 — CLI 가 띄우는 명령은 표시를 물려받지 않는다", () => {
    const env: Record<string, string | undefined> = withFirstChat({}, true);
    expect(takeFirstChat(env)).toBe(true);
    expect(env).not.toHaveProperty(FIRST_CHAT_ENV);
    expect(takeFirstChat(env)).toBe(false);
  });

  it.each([undefined, "", "0", "true", "yes"])("값이 %j 이면 첫 채팅이 아니다", (value) => {
    const env: Record<string, string | undefined> = { [FIRST_CHAT_ENV]: value };
    expect(takeFirstChat(env)).toBe(false);
    expect(env).not.toHaveProperty(FIRST_CHAT_ENV);
  });
});
