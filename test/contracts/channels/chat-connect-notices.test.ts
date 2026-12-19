import { describe, expect, it } from "vitest";
import {
  parseChatConnectNotices,
  readChatConnectNotices,
} from "../../../src/contracts/channels/chat-connect-notices.js";

describe("T-1846 contracts — sponge chat 이 CLI 에 넘기는 접속 줄", () => {
  it("T-1846 CN-1 맞는 배열·빈 배열은 ok, 값 그대로", () => {
    const notices = [
      { text: "Gateway 연결됨", severity: "info" },
      { text: "⚠ telegram 폴링이 멈췄습니다", severity: "warning" },
    ];
    expect(parseChatConnectNotices(notices)).toEqual({ ok: true, value: notices });
    expect(parseChatConnectNotices([])).toEqual({ ok: true, value: [] });
    expect(readChatConnectNotices(JSON.stringify(notices))).toEqual({ ok: true, value: notices });
  });

  it("T-1846 CN-2 모양이 틀리면 던지지 않고 거절 — 등급 밖 값·칸 누락·배열 아님·JSON 아님", () => {
    for (const bad of [[{ text: "x", severity: "error" }], [{ text: "x" }], [{ severity: "info" }], { text: "x", severity: "info" }, "x", null]) {
      const parsed = parseChatConnectNotices(bad);
      expect(parsed.ok).toBe(false);
      expect(readChatConnectNotices(JSON.stringify(bad))).toMatchObject({ ok: false, reason: "bad-shape" });
    }
    expect(readChatConnectNotices("[{")).toEqual({ ok: false, reason: "not-json" });
  });

  it("T-1849 CN-18 printed 칸: 없는 옛 값·true·false 는 ok 그대로, 불리언 아닌 값은 던지지 않고 bad-shape", () => {
    const old = [{ text: "Gateway 연결됨", severity: "info" }];
    const read = readChatConnectNotices(JSON.stringify(old));
    expect(read).toEqual({ ok: true, value: old });
    expect(read.ok && "printed" in read.value[0]!).toBe(false);
    for (const printed of [true, false]) {
      const value = [{ text: "⚠ 첫 프로젝트", severity: "warning", printed }];
      expect(readChatConnectNotices(JSON.stringify(value))).toEqual({ ok: true, value });
    }
    for (const printed of ["yes", 1, null]) {
      expect(readChatConnectNotices(JSON.stringify([{ text: "x", severity: "info", printed }]))).toMatchObject({ ok: false, reason: "bad-shape" });
    }
  });
});
