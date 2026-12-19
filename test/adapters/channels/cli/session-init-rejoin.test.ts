/**
 * T-1242 IX — 재연결의 session.init 이 거부되면 로그에 더해 화면에 한 줄. 받아들여지면 적용만.
 * 첫 연결·`/project` 전환은 자기 답을 기다려 자기 문구로 말하므로 이 함수를 쓰지 않는다
 * (CLI 창 조립의 배선 IX-2·3 은 `test/entrypoints/cli/repl-assembly.test.ts` 가 호출로 본다 — T-1568).
 */
import { describe, expect, it, vi } from "vitest";
import { rejoinSession } from "../../../../src/adapters/channels/cli/session-init-apply.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import type { SessionInitResult } from "../../../../src/contracts/gateway/payloads.js";

const text = cliText("ko").connection;

function deps() {
  return { apply: vi.fn(), warn: vi.fn(), show: vi.fn(), text };
}

describe("rejoinSession (T-1242)", () => {
  it("IX-1 거부되면 기존 로그 1회 + rejoinFailed 1회, 적용 없음", async () => {
    const d = deps();
    await rejoinSession(Promise.reject(new Error(text.responseTimedOut)), d);
    expect(d.warn).toHaveBeenCalledExactlyOnceWith("cli.session.init.failed", { error: `Error: ${text.responseTimedOut}` });
    expect(d.show).toHaveBeenCalledExactlyOnceWith(text.rejoinFailed(text.responseTimedOut));
    expect(d.apply).not.toHaveBeenCalled();
  });

  it("IX-1b 받아들여지면 적용만, 안내·로그 없음", async () => {
    const d = deps();
    const result: SessionInitResult = { sessionKey: "project:a:cli:main" };
    await rejoinSession(Promise.resolve(result), d);
    expect(d.apply).toHaveBeenCalledExactlyOnceWith(result);
    expect(d.show).not.toHaveBeenCalled();
    expect(d.warn).not.toHaveBeenCalled();
  });

});
