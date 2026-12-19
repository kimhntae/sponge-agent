/**
 * T-1339 — a security alert reaches the screen in the warning color.
 * The chain: handler → real InkRenderer `systemMessage` event → reducer entry → ChatEntryRow color.
 * `showSystemMessage` is optional on `CliRenderer`, so a renderer that omits it would drop alerts silently;
 * the real renderers are checked here. Ink's `render` is stubbed so nothing is drawn to the terminal.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: vi.fn(() => ({ unmount: vi.fn(), rerender: vi.fn(), clear: vi.fn(), cleanup: vi.fn(), waitUntilExit: () => Promise.resolve() })),
  };
});

import type { EventEmitter } from "node:events";
import type React from "react";
import { InkRenderer } from "../../../src/adapters/channels/cli/ink-renderer.js";
import { PlainTextRenderer } from "../../../src/adapters/channels/cli/plain-text-renderer.js";
import { ChatEntryRow, type ChatEntry } from "../../../src/adapters/channels/cli/components/ChatLog.js";
import { COLOR } from "../../../src/adapters/channels/cli/theme.js";
import { createSecurityAlertHandler } from "../../../src/entrypoints/cli/security-alert.js";

const noop = (): void => {};
const ALERT = "⚠️ 보안 경고: 위험한 요청이 차단되었습니다";

function inkRenderer(): InkRenderer {
  return new InkRenderer({
    onInput: () => true, onPermissionRespond: noop, onFetchModels: noop, onSetModel: noop, onAbort: noop,
    onShellCommand: noop, onExit: noop, locale: "ko",
  });
}

/** Color of the `<Text>` inside a system entry row (Box > Text). */
function colorOf(entry: ChatEntry): unknown {
  const row = ChatEntryRow({ entry, earlierAttemptLabel: "" }) as React.ReactElement<{ children: React.ReactElement<{ color?: string }> }>;
  return row.props.children.props.color;
}

describe("CLI 보안 경고 렌더 (T-1339)", () => {
  it("핸들러는 경고 텍스트를 severity 'warning' 으로 showSystemMessage 에 넘긴다", () => {
    const showSystemMessage = vi.fn();
    createSecurityAlertHandler({ showSystemMessage })("project:x:cli:main", ALERT);
    expect(showSystemMessage).toHaveBeenCalledTimes(1);
    expect(showSystemMessage).toHaveBeenCalledWith(ALERT, "warning");
  });

  it("실제 렌더러들은 showSystemMessage 를 구현한다 (선택 메서드라 빠지면 경고가 조용히 사라진다)", () => {
    expect(typeof InkRenderer.prototype.showSystemMessage).toBe("function");
    expect(typeof PlainTextRenderer.prototype.showSystemMessage).toBe("function");
  });

  it("실제 InkRenderer 는 경고를 severity 'warning' 인 systemMessage 이벤트로 낸다", () => {
    const renderer = inkRenderer();
    const seen: Array<[string, string | undefined]> = [];
    (renderer as unknown as { emitter: EventEmitter }).emitter.on("systemMessage", (text: string, severity?: string) => {
      seen.push([text, severity]);
    });
    createSecurityAlertHandler(renderer)("project:x:cli:main", ALERT);
    expect(seen).toEqual([[ALERT, "warning"]]);
  });

  it("warning 항목은 경고색(빨강), 그 외는 안내색으로 그려진다", () => {
    expect(COLOR.warning).toBe("red");
    expect(colorOf({ id: "a", type: "system", text: ALERT, severity: "warning" })).toBe(COLOR.warning);
    expect(colorOf({ id: "b", type: "system", text: "안내" })).toBe(COLOR.info);
    expect(COLOR.warning).not.toBe(COLOR.info);
  });
});
