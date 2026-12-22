import { describe, expect, it, vi } from "vitest";
import {
  clearScreen,
  enterOverlayScreen,
  leaveOverlayScreen,
  redrawOverlayScreen,
} from "../../../../src/adapters/channels/cli/terminal.js";

function fakeStream() {
  const write = vi.fn<(chunk: string) => boolean>(() => true);
  return { stream: { write } as unknown as NodeJS.WriteStream, written: () => write.mock.calls.map(([c]) => c).join("") };
}

describe("임시 전체 화면 ANSI", () => {
  it("열기는 대체 화면 진입 → 화면 지우기 → 본문 순서이고 줄은 CRLF 로 나뉜다", () => {
    const t = fakeStream();
    enterOverlayScreen("첫 줄\n둘째 줄", t.stream);
    const out = t.written();
    expect(out.startsWith("\x1B[?1049h")).toBe(true);
    expect(out.indexOf("\x1B[?1049h")).toBeLessThan(out.indexOf("\x1B[2J"));
    expect(out.indexOf("\x1B[2J")).toBeLessThan(out.indexOf("첫 줄"));
    expect(out).toContain("첫 줄\r\n둘째 줄");
  });

  it("닫기는 대체 화면 이탈 하나만 쓴다", () => {
    const t = fakeStream();
    leaveOverlayScreen(t.stream);
    expect(t.written()).toBe("\x1B[?1049l");
  });

  it("다시 그리기는 버퍼를 다시 바꾸지 않는다(커서 저장 위치가 틀어지지 않게)", () => {
    const t = fakeStream();
    redrawOverlayScreen("a\nb", t.stream);
    expect(t.written()).not.toContain("1049");
    expect(t.written()).toContain("a\r\nb");
  });
});

describe("T-1954 clearScreen", () => {
  it("T9 a stream that only has write is enough — one write, nothing thrown", () => {
    const write = vi.fn<(text: string) => boolean>(() => true);
    expect(() => clearScreen({ write })).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
  });
});
