/**
 * T-2390 — 보내지 못한 `/skills new` 줄이 입력 줄에 남는다. 렌더러 옵션(`onSkillCommand`)에서 입력 줄까지의 통로를
 * 실제 Ink 와 가짜 터미널로 본다. 명령 처리기와 클라이언트 쪽은 `entrypoints/cli/repl-assembly.test.ts` 가 본다.
 */
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RenderOptions } from "ink";
import { TerminalScreen } from "../../../helpers/terminal-screen.js";

const harness = vi.hoisted(() => ({ options: {} as object }));

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    render: (node: Parameters<typeof actual.render>[0], options: RenderOptions) =>
      actual.render(node, { ...options, ...harness.options }),
  };
});

import { InkRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";

const COLUMNS = 80;
const ROWS = 24;
const BACKSPACE = "\u007f";
/** 붙여넣기 표식 — 같은 묶음의 Enter 뒤에 렌더 없이 이어 처리된다. */
const paste = (text: string): string => `\u001b[200~${text}\u001b[201~`;

let opened: InkRenderer | undefined;
afterEach(() => {
  opened?.stop();
  opened = undefined;
});

function open(onSkillCommand: (args: string, onNotSent?: () => void) => void) {
  const noop = (): void => {};
  const screen = new TerminalScreen(ROWS, COLUMNS);
  const stdout = Object.assign(new PassThrough(), { columns: COLUMNS, rows: ROWS, isTTY: true });
  stdout.on("data", (chunk: Buffer) => { screen.write(chunk.toString()); });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  harness.options = { stdout, stdin, patchConsole: false, interactive: true };
  opened = new InkRenderer({
    onInput: () => true, onAbort: noop, onPermissionRespond: noop, onShellCommand: noop, onExit: noop,
    onFetchModels: noop, onSetModel: noop, onSkillCommand, locale: "ko", model: "claude-x",
  });
  /** 두 줄긋기 사이 — 입력칸이 그린 행(끝 공백 제거). */
  const draft = (): string[] => {
    const rows = screen.screen();
    const rules = rows.flatMap((row, i) => (/^─{20,}$/.test(row.trimEnd()) ? [i] : []));
    return rules.length < 2 ? [] : rows.slice(rules.at(-2)! + 1, rules.at(-1)).map((row) => row.trimEnd());
  };
  const drafts = (line: string) => vi.waitFor(() => expect(draft()).toEqual([line]));
  return { type: (keys: string): void => { stdin.write(keys); }, drafts };
}

describe("InkRenderer — 보내지 못한 /skills new (T-2390)", () => {
  it("K10·K11 못 보냈으면 친 줄이 남고 이어 친 글자를 덮지 않으며, 보냈으면 빈다", async () => {
    const line = "/skills new deploy-check 배포 점검";
    let sent = false;
    const onSkillCommand = vi.fn((_args: string, onNotSent?: () => void) => { if (!sent) onNotSent?.(); });
    const { type, drafts } = open(onSkillCommand);
    await drafts("❯");
    type(line);
    await drafts(`❯ ${line}`);
    type(`\r${paste("xy")}`);
    await drafts(`❯ ${line}xy`);
    expect(onSkillCommand).toHaveBeenCalledTimes(1);

    sent = true;
    type(BACKSPACE);
    await drafts(`❯ ${line}x`);
    type(BACKSPACE);
    await drafts(`❯ ${line}`);
    type("\r");
    await drafts("❯");
    expect(onSkillCommand.mock.calls.map((call) => call[0])).toEqual(Array(2).fill("new deploy-check 배포 점검"));
  });
});
