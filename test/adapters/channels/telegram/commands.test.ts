import { describe, expect, it } from "vitest";
import {
  cliOnlyCommandIn,
  TELEGRAM_CONVERSATION_COMMANDS,
  TELEGRAM_OWNER_COMMANDS,
  TELEGRAM_OWNER_SERVICE_COMMANDS,
  telegramCommandMenu,
  telegramOwnerCommands,
} from "../../../../src/adapters/channels/telegram/commands.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { isOwnerCommandName } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { parseOwnerCommand, parseSkillsCommand } from "../../../../src/core/commands/owner-command-parse.js";
import { ALL_CHANNEL_DESCRIPTORS, CHANNEL_DESCRIPTORS } from "../../../../src/adapters/channels/descriptors.js";
import { CLI_OWNER_COMMANDS, cliOwnerCommands } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";

describe("Telegram 소유자 명령 원본 하나 — 처리와 프롬프트가 같은 목록을 읽는다 (T-1403)", () => {
  it("T1 어댑터 직접 처리 = model·stop·resume, 서비스 = project·skills·grants·bypass·structure·browser, 합친 목록은 둘의 합(중복 없음)", () => {
    expect([...TELEGRAM_CONVERSATION_COMMANDS].sort()).toEqual(["model", "resume", "stop"]);
    expect([...TELEGRAM_OWNER_SERVICE_COMMANDS].sort()).toEqual(["browser", "bypass", "grants", "project", "skills", "structure"]);
    expect([...TELEGRAM_OWNER_COMMANDS].sort()).toEqual(
      [...TELEGRAM_CONVERSATION_COMMANDS, ...TELEGRAM_OWNER_SERVICE_COMMANDS].sort(),
    );
    expect(new Set(TELEGRAM_OWNER_COMMANDS).size).toBe(TELEGRAM_OWNER_COMMANDS.length);
  });

  it("T2 핸들러는 서비스 명령만 소유자 명령으로 받는다 — stop·resume 는 어댑터 몫, 목록 밖 이름은 아니다", () => {
    for (const name of TELEGRAM_OWNER_SERVICE_COMMANDS) expect(isOwnerCommandName(name), name).toBe(true);
    for (const name of ["stop", "resume", "model", "help", ""]) expect(isOwnerCommandName(name), name).toBe(false);
  });

  it("T4 Telegram 서술자는 같은 목록을 영어 뜻과 함께 싣고, 모든 원격 서술자의 명령마다 뜻이 있다 (T-1443)", () => {
    const commands = CHANNEL_DESCRIPTORS.telegram.ownerCommands;
    expect(commands.map((command) => command.name)).toEqual(TELEGRAM_OWNER_COMMANDS);
    const en = telegramText("en").commands;
    for (const command of commands) {
      expect(command.description, command.name).toBe(en[command.name as keyof typeof en]);
    }
    for (const descriptor of ALL_CHANNEL_DESCRIPTORS) {
      expect(descriptor.ownerCommands.length, descriptor.channelType).toBeGreaterThan(0);
      for (const command of descriptor.ownerCommands) expect(command.description.trim(), command.name).not.toBe("");
    }
  });

  it("T4 뜻 하나가 빠진 목록은 컴파일되지 않는다", () => {
    const { stop: _stop, ...missingStop } = telegramText("en").commands;
    // @ts-expect-error -- every Telegram owner command needs a meaning
    expect(() => telegramOwnerCommands(missingStop)).not.toThrow();
  });
});

describe("Telegram `/` 메뉴 — 같은 원본에서 파생 (T-1448)", () => {
  it("T-1448 이름은 소유자 명령 목록 순서 그대로, 뜻은 넘긴 원본 그대로다(사본 없음)", () => {
    const en = telegramText("en").commands;
    const menu = telegramCommandMenu(en);
    expect(menu.map((entry) => entry.command)).toEqual([...TELEGRAM_OWNER_COMMANDS]);
    for (const entry of menu) expect(entry.description).toBe(en[entry.command as keyof typeof en]);
    const changed = telegramCommandMenu({ ...en, stop: "changed meaning" });
    expect(changed.find((entry) => entry.command === "stop")?.description).toBe("changed meaning");
  });

  it.each(["ko", "en"] as const)("T-1448 %s 원본은 Telegram 한도(이름 1~32자 a-z0-9_, 뜻 1~256자, 100개 이하)를 지킨다", (locale) => {
    const menu = telegramCommandMenu(telegramText(locale).commands);
    expect(menu.length).toBeLessThanOrEqual(100);
    for (const entry of menu) {
      expect(entry.command, entry.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(entry.description.length, entry.command).toBeGreaterThanOrEqual(1);
      expect(entry.description.length, entry.command).toBeLessThanOrEqual(256);
    }
  });
});

describe("Telegram 명령 형식 — 실제로 받는 것만 (T-2104)", () => {
  const commands = CHANNEL_DESCRIPTORS.telegram.ownerCommands;
  const argsOf = (name: string) => commands.find((command) => command.name === name)?.args;

  /** `[a|b <n> [c]]` → every way to type it, with sample values for the placeholders. */
  function samples(form: string): string[] {
    const body = form.startsWith("[") && form.endsWith("]") ? form.slice(1, -1) : form;
    return body.split("|").flatMap((branch) => {
      const optional = / \[([^\]]*)\]/.exec(branch);
      return optional ? [branch.replace(optional[0], ""), branch.replace(optional[0], ` ${optional[1]}`)] : [branch];
    }).map((text) => text
      .replace("[n,n]", "1,2").replace("n,n", "1,2").replace(/<n>|<number>/g, "1")
      .replace("<url>", "https://example.com").replace("<path>", "notes/a.md")
      .replace(/<name>/g, "a").replace("[description]", "what it is for"));
  }

  it.each(TELEGRAM_OWNER_SERVICE_COMMANDS.map((name) => [name] as const))("G1 /%s 의 형식은 전부 문법이 받는다", (name) => {
    const typed = samples(argsOf(name)!);
    expect(typed.length).toBeGreaterThan(0);
    for (const args of typed) {
      expect(args).not.toMatch(/[<>[\]]/);
      const parsed = name === "skills" ? parseSkillsCommand(args) : parseOwnerCommand(name, args);
      expect(parsed.ok, `/${name} ${args}`).toBe(true);
    }
  });

  it("G2 /skills 는 Telegram 이 받는 목록·조회·승인·켜고 끄기만", () => {
    expect(argsOf("skills")).toBe("[list|show <name>|approve <name>|on <name>|off <name>]");
  });

  it("G3 서비스 명령에는 영어 형식이 있고 stop·resume 에는 없다", () => {
    for (const name of TELEGRAM_OWNER_SERVICE_COMMANDS) {
      expect(argsOf(name), name).toBeTruthy();
      expect(argsOf(name), name).not.toMatch(/[ㄱ-힝]/);
    }
    for (const name of TELEGRAM_CONVERSATION_COMMANDS) {
      expect("args" in commands.find((command) => command.name === name)!, name).toBe(false);
    }
    for (const sub of ["list", "use", "new", "delete"]) expect(argsOf("project")).toContain(sub);
  });

  it("G4 `/` 메뉴에는 형식이 실리지 않는다", () => {
    for (const locale of ["ko", "en"] as const) {
      for (const entry of telegramCommandMenu(telegramText(locale).commands)) {
        expect(Object.keys(entry).sort()).toEqual(["command", "description"]);
        const form = argsOf(entry.command);
        if (form !== undefined) expect(entry.description).not.toContain(form);
      }
    }
  });
});

describe("/project 설명은 이름을 생략하면 어떻게 되는지 말한다 (T-2110)", () => {
  it("T-2110 모델이 읽는 /project 뜻은 두 채널이 같고, 이름 없는 delete 는 고르는 것이라고 말한다", () => {
    const { commands, grantsArgs } = cliText("en").slash;
    const meaningIn = (list: readonly { readonly name: string; readonly description: string }[]) =>
      list.find((command) => command.name === "project")?.description;
    const cli = meaningIn(cliOwnerCommands(commands, grantsArgs));
    expect(cli).toMatch(/delete without a name\b.*\bpick/i);
    expect(meaningIn(CHANNEL_DESCRIPTORS.telegram.ownerCommands)).toBe(cli);
  });

  it("T-2110 한국어 /project 설명도 두 채널이 같고 같은 뜻이다", () => {
    const cli = cliText("ko").slash.commands.project;
    expect(cli).toMatch(/이름 없이 delete.*골라/);
    expect(telegramText("ko").commands.project).toBe(cli);
  });
});

describe("CLI 에만 있는 명령 판정 (T-2401)", () => {
  const telegramNames: readonly string[] = TELEGRAM_OWNER_COMMANDS;
  const cliOnly = CLI_OWNER_COMMANDS.filter((name) => !telegramNames.includes(name));
  const give = (name: string, forwarded = false, cli: readonly string[] = CLI_OWNER_COMMANDS) =>
    cliOnlyCommandIn({ name, args: "" }, forwarded, cli);

  it("U1 CLI 에만 있는 이름은 그 이름을 돌려준다", () => {
    expect(cliOnly).toEqual(expect.arrayContaining(["compact", "usage", "clear"]));
    for (const name of cliOnly) expect(give(name), name).toBe(name);
  });

  it("U2·U3 Telegram 명령·모르는 이름·슬래시 줄이 아닌 글은 아니다", () => {
    for (const name of [...TELEGRAM_OWNER_COMMANDS, "weather", "ghost", "start"]) expect(give(name), name).toBeUndefined();
    expect(cliOnlyCommandIn(undefined, false, CLI_OWNER_COMMANDS)).toBeUndefined();
  });

  it("U4 전달한 글은 아니다", () => {
    expect(give("compact", true)).toBeUndefined();
  });

  it("U5 이름은 받은 목록을 따른다", () => {
    expect(give("newcmd", false, [...CLI_OWNER_COMMANDS, "newcmd"])).toBe("newcmd");
    expect(give("newcmd")).toBeUndefined();
  });
});
