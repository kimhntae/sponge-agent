import { describe, expect, it } from "vitest";
import { catchUpLine, unseenTurns } from "../../../src/core/sessions/continuation-notice.js";

describe("continuation-notice", () => {
  it("N-01 내 채널 마지막 user 줄 뒤 cli 턴 2개 → { channel: cli, turns: 2, runId: 마지막 }", () => {
    const entries = [
      { role: "user", text: "텔레그램 질문", runId: "r1", channel: "telegram" },
      { role: "assistant", text: "답", runId: "r1", channel: "telegram" },
      { role: "user", text: "CLI 에서 이어서", runId: "r2", channel: "cli" },
      { role: "assistant", text: "CLI 답", runId: "r2", channel: "cli" },
      { role: "user", text: "둘째", runId: "r3", channel: "cli" },
    ];
    expect(unseenTurns(entries, "telegram")).toEqual({ channel: "cli", turns: 2, runId: "r3" });
  });

  it("N-02 마지막 user 줄이 같은 채널이면 보지 못한 턴 없음", () => {
    const entries = [
      { role: "user", text: "CLI", runId: "r1", channel: "cli" },
      { role: "user", text: "텔레그램", runId: "r2", channel: "telegram" },
      { role: "assistant", text: "답", runId: "r2", channel: "telegram" },
    ];
    expect(unseenTurns(entries, "telegram")).toBeUndefined();
  });

  it("N-02 channel 칸이 없는 옛 줄에서 세기를 멈춘다 — 그 앞 줄이 다른 채널이어도 세지 않는다", () => {
    const entries = [
      { role: "user", text: "CLI", runId: "r1", channel: "cli" },
      { role: "user", text: "옛 줄", runId: "r2" },
    ];
    expect(unseenTurns(entries, "telegram")).toBeUndefined();
    const withNew = [...entries, { role: "user", text: "새", runId: "r3", channel: "cli" }];
    expect(unseenTurns(withNew, "telegram")).toEqual({ channel: "cli", turns: 1, runId: "r3" });
  });

  describe("답 없이 끝난 내 채널 run 은 본 것으로 치지 않는다 (T-1260)", () => {
    const user = (runId: string, channel?: string) => ({ role: "user", text: `u-${runId}`, runId, ...(channel ? { channel } : {}) });
    const answer = (runId: string, channel: string) => ({ role: "assistant", text: `a-${runId}`, runId, channel });

    it("N-03 답한 cli 턴 뒤 답 없는 telegram 줄은 건너뛰고 cli 턴을 센다", () => {
      const entries = [user("r1", "cli"), answer("r1", "cli"), user("r2", "telegram")];
      expect(unseenTurns(entries, "telegram")).toEqual({ channel: "cli", turns: 1, runId: "r1" });
    });

    it("N-03b 답 없는 telegram 줄이 연달아 둘이어도 건너뛰고 세지 않는다", () => {
      const entries = [user("r1", "cli"), answer("r1", "cli"), user("r2", "telegram"), user("r3", "telegram")];
      expect(unseenTurns(entries, "telegram")).toEqual({ channel: "cli", turns: 1, runId: "r1" });
    });

    it("N-04 답 없는 줄만 건너뛰고 답한 내 채널 줄에서는 끊는다", () => {
      const entries = [user("r1", "telegram"), answer("r1", "telegram"), user("r2", "cli"), answer("r2", "cli"), user("r3", "telegram")];
      expect(unseenTurns(entries, "telegram")).toEqual({ channel: "cli", turns: 1, runId: "r2" });
      const bothAnswered = [user("r1", "telegram"), answer("r1", "telegram"), user("r2", "telegram"), answer("r2", "telegram")];
      expect(unseenTurns(bothAnswered, "telegram")).toBeUndefined();
    });

    it("N-05 답 없는 다른 채널 줄은 그대로 센다", () => {
      const entries = [user("r1", "telegram"), answer("r1", "telegram"), user("r2", "cli"), user("r3", "cli")];
      expect(unseenTurns(entries, "telegram")).toEqual({ channel: "cli", turns: 2, runId: "r3" });
    });

    it("N-06 채널 없는 줄은 여전히 구간을 끊는다", () => {
      const entries = [user("r1", "cli"), answer("r1", "cli"), user("r2"), user("r3", "telegram")];
      expect(unseenTurns(entries, "telegram")).toBeUndefined();
    });

    it("N-07 다른 runId 의 assistant 줄은 답이 아니다", () => {
      const entries = [user("r1", "cli"), answer("r1", "cli"), user("r2", "telegram"), answer("r9", "telegram")];
      expect(unseenTurns(entries, "telegram")).toEqual({ channel: "cli", turns: 1, runId: "r1" });
    });
  });

  it("내 채널 줄이 하나도 없는 대화는 다른 채널 user 턴을 전부 센다", () => {
    const entries = [
      { role: "user", text: "a", runId: "r1", channel: "cli" },
      { role: "user", text: "b", runId: "r2", channel: "cli" },
      { role: "user", text: "c", runId: "r3", channel: "cli" },
    ];
    expect(unseenTurns(entries, "telegram")?.turns).toBe(3);
  });

  it("user 줄이 없으면 없음", () => {
    expect(unseenTurns([], "telegram")).toBeUndefined();
    expect(unseenTurns([{ role: "assistant", text: "a", runId: "r", channel: "cli" }], "telegram")).toBeUndefined();
  });

  it("catchUpLine 은 채널·턴 수와 '정리한 뒤 답하라'를 한 줄로 담는다", () => {
    const line = catchUpLine({ channel: "cli", turns: 3, runId: "r" });
    expect(line).toContain("last 3 turns");
    expect(line).toContain("held on cli");
    expect(line).toContain("recap");
    expect(line).not.toContain("\n");
  });
});
