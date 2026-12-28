/**
 * T-556 A11 — the renderer→REPL events are typed by one map (`ReplEvents`). C-EV1 proves the type actually refuses a
 * wrong name or argument (`pnpm typecheck:test` fails if a `@ts-expect-error` below stops being an error). C-EV2 calls the
 * real renderer and mounts the real hook: the emitted, subscribed and mapped names are one set.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import React from "react";
import { describe, expect, it, vi } from "vitest";

// The real `render` stays; one call is replaced below so building a renderer draws nothing.
vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return { ...actual, render: vi.fn(actual.render) };
});

import { render, Text } from "ink";
import { InkRenderer } from "../../../../../src/adapters/channels/cli/ink-renderer.js";
import { useGatewayEvents } from "../../../../../src/adapters/channels/cli/components/useGatewayEvents.js";
import { cliText } from "../../../../../src/adapters/channels/cli/cli-text.js";
import type { ReplEvents } from "../../../../../src/adapters/channels/cli/components/repl-events.js";

/** Every key of the map, checked both ways by `satisfies` (a missing or an extra key does not compile). */
const MAP_KEYS = {
  runStart: true,
  foreignRunStart: true,
  foreignRunLeft: true,
  chunk: true,
  attemptRestart: true,
  toolStart: true,
  toolDone: true,
  runEnd: true,
  systemMessage: true,
  thinkingChunk: true,
  thinkingDone: true,
  permissionChallenge: true,
  permissionSettled: true,
  sessionCleared: true,
  modelsReceived: true,
  skillsReceived: true,
  skillSwitched: true,
  sessionsReceived: true,
  projectPrompt: true,
  sessionRestored: true,
  usageOverlay: true,
  skillCatalog: true,
  modelSet: true,
  defaultModelMismatchBlocked: true,
  compacted: true,
  compactFailed: true,
  compactUnresolved: true,
  compactSkipped: true,
  cronActivity: true,
  systemJobActivity: true,
  systemJobsSnapshot: true,
  cronJobsSnapshot: true,
  connectionLost: true,
  sessionChanged: true,
  trustChanged: true,
  telegramBindingChanged: true,
  bypassChanged: true,
  workspaceChanged: true,
  shellProgress: true,
} satisfies Record<keyof ReplEvents, true>;

const KEYS = Object.keys(MAP_KEYS).sort();
const noop = (): void => {};

/** A real renderer whose screen is not drawn, with the emitter it handed to `ReplApp`. */
function undrawnRenderer(): { renderer: InkRenderer; emitter: EventEmitter } {
  vi.mocked(render).mockImplementationOnce(() => ({ unmount: noop, waitUntilExit: () => new Promise(noop) }) as unknown as ReturnType<typeof render>);
  const renderer = new InkRenderer({
    onInput: () => true, onPermissionRespond: noop, onFetchModels: noop, onSetModel: noop, onAbort: noop,
    onShellCommand: noop, onExit: noop, locale: "ko",
  });
  const element = vi.mocked(render).mock.calls.at(-1)![0] as React.ReactElement<{ emitter: EventEmitter }>;
  return { renderer, emitter: element.props.emitter };
}

describe("T-556 ReplEvents — 렌더러와 REPL 사이의 이벤트 약속", () => {
  it("C-EV1 없는 이벤트 이름·틀린 인자는 타입이 막는다", () => {
    const emitter = new EventEmitter<ReplEvents>();
    // The wrong calls run with no listener attached — what matters is that each line is a compile error.
    // @ts-expect-error — a misspelled event name is not in the map
    emitter.emit("runStrat", "r1");
    // @ts-expect-error — `runStart` carries a run id string, not a number
    emitter.emit("runStart", 1);
    // @ts-expect-error — `modelSet` needs both the profile id and the model
    emitter.emit("modelSet", "p1");
    const seen: string[] = [];
    emitter.on("runStart", (runId) => seen.push(runId));
    emitter.emit("runStart", "r2");
    expect(seen).toEqual(["r2"]);
  });

  it("C-EV2 렌더러의 메서드를 전부 부르면 내는 이름은 맵의 키와 같다", () => {
    const { renderer, emitter } = undrawnRenderer();
    const emitted = new Set<string>();
    vi.spyOn(emitter, "emit").mockImplementation((name) => {
      emitted.add(String(name));
      return true;
    });
    // The list comes from the prototype, so a new method with a new event is called without editing this test.
    // `stop` only closes the screen.
    const methods = Object.getOwnPropertyNames(InkRenderer.prototype).filter((name) => name !== "constructor" && name !== "stop");
    for (const name of methods) {
      (renderer as unknown as Record<string, (...args: unknown[]) => void>)[name]!("a", "b", "c", "d");
    }
    expect([...emitted].sort()).toEqual(KEYS);
  });

  it("C-EV2 REPL 훅이 구독하는 이름은 맵의 키와 같고, 해제하면 남는 구독이 없다", async () => {
    const emitter = new EventEmitter<ReplEvents>();
    function Probe(): React.ReactElement {
      useGatewayEvents({
        emitter,
        onCompact: noop,
        dispatch: noop,
        runStartRef: { current: null },
        setRunStartTime: noop,
        compactPendingRef: { current: false },
        resetScreen: noop,
        text: cliText("ko").repl,
      });
      return React.createElement(Text, null, "probe");
    }
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
    const app = render(React.createElement(Probe), { stdout: stdout as never, debug: true, exitOnCtrlC: false, patchConsole: false });
    const subscribed = (): string[] => emitter.eventNames().map(String).sort();
    try {
      await vi.waitFor(() => expect(subscribed()).toEqual(KEYS));
    } finally {
      app.unmount();
    }
    await vi.waitFor(() => expect(subscribed()).toEqual([]));
  });
});
