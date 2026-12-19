import { describe, expect, it } from "vitest";
import { BUILTIN_COMMANDS, CLI_OWNER_COMMANDS, cliOwnerCommands } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { commandDescriptors } from "../../../../src/adapters/channels/cli/slash-handler.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

describe("CLI 내장 명령 원본 하나 — REPL 과 프롬프트가 같은 목록을 읽는다 (T-1403)", () => {
  it("T5 이름 목록은 내장 명령 순서 그대로다", () => {
    expect(CLI_OWNER_COMMANDS).toEqual([
      "help", "clear", "resume", "session", "model", "project", "skills", "abort",
      "compact", "usage", "context", "grants", "bypass", "structure", "browser", "exit",
    ]);
    expect(CLI_OWNER_COMMANDS).toEqual(BUILTIN_COMMANDS.map((command) => command.name));
  });

  it("T5 REPL 도움말·타입어헤드의 목록이 같은 원본에서 나온다", () => {
    expect(commandDescriptors(cliText("ko").slash).map((d) => d.name)).toEqual(CLI_OWNER_COMMANDS);
  });
});

describe("CLI 명령 뜻은 REPL 도움말 문구 그대로 (T-1443)", () => {
  it("T6 이름 순서는 내장 목록 그대로, 뜻은 영어 도움말 문구와 같다", () => {
    const en = cliText("en").slash.commands;
    const commands = cliOwnerCommands(en, cliText("en").slash.grantsArgs);
    expect(commands.map((command) => command.name)).toEqual(BUILTIN_COMMANDS.map((command) => command.name));
    for (const command of commands) expect(command.description, command.name).toBe(en[command.name as keyof typeof en]);
  });

  it("T6 뜻 하나가 빠진 목록은 컴파일되지 않는다", () => {
    const { exit: _exit, ...missingExit } = cliText("en").slash.commands;
    // @ts-expect-error -- every built-in command needs a meaning
    expect(() => cliOwnerCommands(missingExit, "")).not.toThrow();
  });
});

describe("CLI 명령 형식은 내장 목록의 args 그대로 (T-2104)", () => {
  it("B1 형식이 있는 명령에만 args 가 실리고, grants 는 넘긴 문구다", () => {
    const slash = cliText("en").slash;
    const commands = cliOwnerCommands(slash.commands, slash.grantsArgs);
    for (const [i, builtin] of BUILTIN_COMMANDS.entries()) {
      const command = commands[i]!;
      if (!("args" in builtin)) expect("args" in command, builtin.name).toBe(false);
      else expect(command.args, builtin.name).toBe(builtin.args ?? slash.grantsArgs);
    }
    expect(commands.find((command) => command.name === "project")?.args).toContain("delete");
    expect(commands.find((command) => command.name === "grants")?.args).toBe("[revoke <number>]");
  });
});
