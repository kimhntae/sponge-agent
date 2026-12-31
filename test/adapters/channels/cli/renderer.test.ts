import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";

const originalIsTTY = process.stdout.isTTY;
// The non-TTY branch never reads the Ink options.
const UNUSED_OPTIONS = {} as Parameters<typeof createCliRenderer>[0];

afterEach(() => {
  Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true });
  vi.restoreAllMocks();
});

describe("createCliRenderer — TTY 가 아니면 Ink 전용 메서드가 없고, 선택 호출이 아무 일도 하지 않는다", () => {
  it("non-TTY 렌더러에는 Ink 전용 메서드가 없다 — 호출부의 `?.()` 가 그대로 건너뛴다", () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    const renderer = createCliRenderer(UNUSED_OPTIONS);
    expect(renderer.setSessionKey).toBeUndefined();
    expect(renderer.setWorkspaceDir).toBeUndefined();
    expect(renderer.onCompacted).toBeUndefined();
    expect(renderer.showPermissionChallenge).toBeUndefined();
    // CL-18 T-188 — closing a turn on a lost connection is Ink-only too.
    expect(renderer.onConnectionLost).toBeUndefined();
    expect(() => {
      renderer.setSessionKey?.("project:daily:cli:main");
      renderer.onCronActivity?.({} as never);
      renderer.onConnectionLost?.();
    }).not.toThrow();
  });

  it("non-TTY 의 showSystemMessage 는 표시 힌트(severity)를 받아도 글자를 그대로 출력한다", () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const renderer = createCliRenderer(UNUSED_OPTIONS);
    renderer.showSystemMessage?.("경고 한 줄", "warning");
    expect(write).toHaveBeenCalledWith("경고 한 줄\n");
  });

  it("T-2428 W3 non-TTY 는 답 뒤의 알림도 받은 자리에서 바로 출력한다", () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    createCliRenderer(UNUSED_OPTIONS).showSystemMessage?.("대체 알림", "warning", undefined, true);
    expect(write).toHaveBeenCalledWith("대체 알림\n");
  });

  it("T-1849 CN-24 non-TTY 는 화면이 없으니 만들 때 onConnectNotices 에 \"no-screen\" 을 한 번 알리고, 접속 줄을 stdout 에 쓰지 않는다", () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const onConnectNotices = vi.fn();
    createCliRenderer({
      ...UNUSED_OPTIONS,
      connectNotices: [{ text: "Gateway 연결됨 (세션 모드)", severity: "info" }],
      onConnectNotices,
    });
    expect(onConnectNotices.mock.calls).toEqual([["no-screen"]]);
    expect(write).not.toHaveBeenCalled();
  });
});
