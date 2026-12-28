import React from "react";
import { PassThrough } from "node:stream";
import { render, renderToString } from "ink";
import { describe, expect, it, vi } from "vitest";
import { withCurrentModel as withCurrentModelIn } from "../../../../../../src/adapters/channels/cli/components/setup/model-options.js";
import { ModelStep } from "../../../../../../src/adapters/channels/cli/components/setup/ModelStep.js";
import { setupText } from "../../../../../../src/adapters/channels/cli/components/setup/setup-text.js";
import type { ModelProfileEntry } from "../../../../../../src/contracts/gateway/payloads.js";
import { lastScreen } from "../../../../../helpers/ink-screen.js";

const withCurrentModel = (models: Parameters<typeof withCurrentModelIn>[0], currentModel: string) =>
  withCurrentModelIn(models, currentModel, setupText("ko").model.currentSetting);

const entry = (profileId: string, provider = "anthropic") => ({ profileId, provider, model: profileId, isDefault: false });

const deepFreeze = (models: ModelProfileEntry[]): ModelProfileEntry[] =>
  Object.freeze(models.map((m) => Object.freeze({ ...m }))) as ModelProfileEntry[];

describe("모델 선택지 — 저장된 기본 모델을 잃지 않는다 (5번)", () => {
  const models = [entry("a"), entry("b")];

  it("T-237 후보 안이면 그 줄 이름 끝에 '(현재 설정)' 을 붙이고, 자리·선택 값·다른 줄은 그대로다", () => {
    const options = withCurrentModel(models, "b");
    expect(options.map((m) => m.model)).toEqual(["a", "b (현재 설정)"]);
    expect(options.map(({ profileId, provider, isDefault }) => ({ profileId, provider, isDefault }))).toEqual(
      models.map(({ profileId, provider, isDefault }) => ({ profileId, provider, isDefault })),
    );
    expect(options[0]).toBe(models[0]);
  });

  it("T-237 입력 배열·객체를 바꾸지 않는다 — 다시 불러도 표시는 한 번만 붙는다", () => {
    const frozen = deepFreeze(models);
    const first = withCurrentModel(frozen, "b");
    const second = withCurrentModel(frozen, "b");
    expect(first).not.toBe(frozen);
    expect(frozen.map((m) => m.model)).toEqual(["a", "b"]);
    expect(second[1]?.model).toBe("b (현재 설정)");
  });

  it("T-237 영어 설정이면 '(current setting)' 을 붙인다", () => {
    const options = withCurrentModelIn(models, "a", setupText("en").model.currentSetting);
    expect(options[0]?.model).toBe("a (current setting)");
  });

  it("후보에 없으면 맨 위에 '현재 설정'으로 둔다 — Enter만 쳐도 그 모델이 유지된다", () => {
    const options = withCurrentModel(models, "cc-claude-haiku-4-5-20251001");
    expect(options[0]).toMatchObject({ profileId: "cc-claude-haiku-4-5-20251001", provider: "현재 설정" });
    expect(options.slice(1)).toEqual(models);
  });

  it("현재 모델이 비어 있으면(처음 설치) 목록 그대로다", () => {
    expect(withCurrentModel(models, "")).toBe(models);
  });
});

const noop = () => {};
const ENTER = "\r";

/** Just enough of a terminal for ink: keys go in through `press`, the last frame comes out of `frame`. */
function fakeTerminal() {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean };
  stdout.columns = 100;
  stdout.rows = 40;
  stdout.isTTY = true;
  const last = lastScreen(stdout);
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: (on: boolean) => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = noop;
  stdin.ref = noop;
  stdin.unref = noop;
  return { stdout, stdin, frame: last, press: (keys: string) => stdin.write(keys) };
}

describe("ModelStep — 후보 안의 저장된 모델 (T-237)", () => {
  const candidates = [entry("cc-sonnet", "claudecode"), entry("cc-haiku", "claudecode")];
  const props = { models: candidates, currentModel: "cc-haiku", onNext: noop, onPrev: noop, error: null, attempted: false };

  it("T-237 그 줄에 '(현재 설정)' 과 커서가 있고 맨 위로 옮기지 않는다", () => {
    const out = renderToString(React.createElement(ModelStep, { ...props, onSelect: noop, text: setupText("ko").model }), {
      columns: 100,
    });
    const lines = out.split("\n").filter((l) => l.includes("cc-"));
    expect(lines).toEqual(["  cc-sonnet (claudecode)", "> cc-haiku (현재 설정) (claudecode)"]);
  });

  it("T-237 Enter 만 치면 저장되는 값은 표시 문구 없는 profileId 그대로다", async () => {
    const terminal = fakeTerminal();
    const onSelect = vi.fn();
    const app = render(React.createElement(ModelStep, { ...props, onSelect, text: setupText("ko").model }), {
      stdout: terminal.stdout as never,
      stdin: terminal.stdin as never,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      await vi.waitFor(() => expect(terminal.frame()).toContain("> cc-haiku (현재 설정)"));
      terminal.press(ENTER);
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1));
      expect(onSelect).toHaveBeenCalledWith("cc-haiku");
    } finally {
      app.unmount();
    }
  });
});
