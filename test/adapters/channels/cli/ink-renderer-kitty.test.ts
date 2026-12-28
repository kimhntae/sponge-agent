/**
 * T-1954 — on Ink 8 the renderer hands kitty keyboard detection back to Ink (`mode: "auto"`). Ink 8 reads the
 * terminal's answer through the same input path as the keys, so the render-time probe T-1952 added for Ink 7 is gone.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: vi.fn(() => ({ unmount: vi.fn(), rerender: vi.fn(), clear: vi.fn(), cleanup: vi.fn(), waitUntilExit: () => Promise.resolve() })),
  };
});

import { render } from "ink";
import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";

const noop = (): void => {};
const base = { onInput: vi.fn(), onPermissionRespond: noop, onFetchModels: noop, onSetModel: noop, onAbort: noop, onShellCommand: noop, onExit: noop, locale: "ko" as const };
const lastOptions = (): unknown => vi.mocked(render).mock.calls.at(-1)?.[1];

describe("T-1954 InkRenderer — kitty keyboard detection is Ink's", () => {
  it("T5-a the render options ask Ink to detect: exactly { kittyKeyboard: { mode: \"auto\" }, incrementalRendering: true }", () => {
    new InkRenderer(base);
    expect(lastOptions()).toEqual({ kittyKeyboard: { mode: "auto" }, incrementalRendering: true });
  });

  it("T5-b an extra kittyKeyboard flag from a caller does not turn detection into enabled/disabled", () => {
    new InkRenderer({ ...base, ...({ kittyKeyboard: true } as object) });
    expect(lastOptions()).toEqual({ kittyKeyboard: { mode: "auto" }, incrementalRendering: true });
  });
});
