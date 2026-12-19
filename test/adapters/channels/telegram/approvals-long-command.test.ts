/**
 * Telegram 승인 창의 bash 명령 — 자르지 않고 보이고, 길면 코드 블록, 한도를 넘으면 잘렸다고 밝히고 거부만 (T-1389).
 * 케이스 L·C·X·E·O.
 */
import { describe, it, expect, vi } from "vitest";
import { InlineKeyboard } from "grammy";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import {
  INLINE_COMMAND_MAX,
  TelegramApprovals,
  formatApprovalMessage,
  layoutApprovalMessage,
} from "../../../../src/adapters/channels/telegram/approvals.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText, type ApprovalClosedAs } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "../../../../src/adapters/channels/telegram/split.js";

vi.mock("grammy", () => ({
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const kb = { text: () => kb, row: () => kb };
    return kb;
  }),
}));

const T = telegramText("ko").approval;
const CHAT = 91;
const key = chatIdToSessionKey(CHAT);

const bash = (command: string, paths: readonly string[] = ["/outside/x"]): ApprovalRequest => ({
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: paths.map((path) => ({ path, mode: "write" as const })),
  command,
  scopes: ["once", "session", "persistent"],
});

/** 본문 길이가 정확히 `target` 이 되는 ASCII 명령(블록 모양). 열린 창 기준. */
function commandForLength(target: number): string {
  const probe = "x".repeat(INLINE_COMMAND_MAX + 1);
  const base = layoutApprovalMessage(bash(probe), T).text.length - probe.length;
  return "y".repeat(target - base);
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 엔티티가 덮는 글자(JS UTF-16 인덱스 = Telegram 오프셋 단위). */
function covered(text: string, entities: readonly { offset: number; length: number }[]): string[] {
  return entities.map((e) => text.slice(e.offset, e.offset + e.length));
}

const CLOSINGS: ApprovalClosedAs[] = ["once", "session", "persistent", "deny", "unavailable", "timeout", "stopped", "superseded"];

describe("layoutApprovalMessage — 명령 모양 (T-1389 L)", () => {
  it("L1 80자 한 줄 명령은 지금 모양 그대로 — `명령: <cmd>` 한 줄, 엔티티 없음", () => {
    const command = "a".repeat(INLINE_COMMAND_MAX);
    expect(INLINE_COMMAND_MAX).toBe(80);
    const m = layoutApprovalMessage(bash(command), T);
    expect(m.text.split("\n")).toContain(T.command(command));
    expect(m.entities).toEqual([]);
    expect(m.denyOnly).toBe(false);
    expect(formatApprovalMessage(bash(command), T)).toBe(m.text);
  });

  it("L2 81자 한 줄 명령은 라벨 줄 아래 pre 블록으로 전부 나온다", () => {
    const command = "b".repeat(INLINE_COMMAND_MAX + 1);
    const m = layoutApprovalMessage(bash(command), T);
    const lines = m.text.split("\n");
    expect(lines[lines.indexOf(T.commandLabel) + 1]).toBe(command);
    expect(m.entities).toHaveLength(1);
    expect(m.entities[0]!.type).toBe("pre");
    expect(covered(m.text, m.entities)).toEqual([command]);
    expect(m.text).toContain(T.onceShellNote);
    expect(m.text.split("\n").at(-1)).toBe(T.howToAnswer);
    expect(m.denyOnly).toBe(false);
  });

  it("L3 짧아도 줄바꿈이 든 명령은 블록이고 줄바꿈을 그대로 둔다", () => {
    const command = "cd /tmp\nls -la";
    const m = layoutApprovalMessage(bash(command), T);
    expect(covered(m.text, m.entities)).toEqual([command]);
    expect(m.text).toContain(`${T.commandLabel}\ncd /tmp\nls -la\n`);
  });

  it("L4 300~3000자 명령도 잘리지 않고 … 없이 전부, 엔티티 범위와 같다", () => {
    for (const n of [301, 1200, 3000]) {
      const command = `echo ${"z".repeat(n - 5)}`;
      const m = layoutApprovalMessage(bash(command), T);
      expect(covered(m.text, m.entities)).toEqual([command]);
      expect(m.text).not.toContain("…");
      expect(m.denyOnly).toBe(false);
    }
  });
});

describe("layoutApprovalMessage — 오프셋 (T-1389 O)", () => {
  it("O1~O4 한글·이모지·<·&·백틱이 앞뒤에 있어도 엔티티가 덮는 글자가 명령과 같다", () => {
    const commands = [
      `printf '한글 출력 <b>&amp;</b>' > /outside/x && echo \`date\` ${"가".repeat(90)}`,
      `echo "😀👍🏽 ${"🎉".repeat(50)}" > /outside/x`,
      `cat <<'EOF' > /outside/x\n<script>&</script>\n\`\`\`\nEOF`,
    ];
    for (const command of commands) {
      const req: ApprovalRequest = { ...bash(command, ["/밖/폴더/파일 😀.txt"]) };
      const m = layoutApprovalMessage(req, T);
      expect(covered(m.text, m.entities)).toEqual([command]);
      expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    }
  });
});

describe("layoutApprovalMessage — 메시지 한도 (T-1389 C)", () => {
  it("C1 본문이 정확히 4096자가 되는 명령은 잘리지 않는다", () => {
    const command = commandForLength(TELEGRAM_MAX_MESSAGE_LENGTH);
    const m = layoutApprovalMessage(bash(command), T);
    expect(m.text.length).toBe(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(m.denyOnly).toBe(false);
    expect(covered(m.text, m.entities)).toEqual([command]);
  });

  it("C2 4097자가 되는 명령은 앞부분만, 잘렸다는 줄(N·M)·거부 안내가 붙고 once 안내는 없다", () => {
    const command = commandForLength(TELEGRAM_MAX_MESSAGE_LENGTH + 1);
    const m = layoutApprovalMessage(bash(command), T);
    expect(m.denyOnly).toBe(true);
    expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    const [shown] = covered(m.text, m.entities);
    expect(command.startsWith(shown!)).toBe(true);
    expect(shown!.length).toBeLessThan(command.length);
    expect(m.text).toContain(T.commandCut(shown!.length, command.length));
    expect(m.text).not.toContain(T.onceShellNote);
    expect(m.text.split("\n").at(-1)).toBe(T.commandCutHowToAnswer);
  });

  it("C2' 한글·이모지 명령의 N·M 은 코드 포인트(보이는 글자) 수다", () => {
    const command = `echo ${"😀".repeat(3000)}`;
    const m = layoutApprovalMessage(bash(command), T);
    const [shown] = covered(m.text, m.entities);
    expect(m.text).toContain(T.commandCut(Array.from(shown!).length, Array.from(command).length));
    expect(Array.from(command).length).toBe(3005);
  });

  it("C3 자르는 자리에 서로게이트 쌍이 걸려도 짝 잃은 서로게이트가 없다", () => {
    // 자르는 자리를 한 칸씩 옮겨 가며 이모지 경계와 어긋나는 경우를 반드시 지난다.
    for (const pad of [0, 1]) {
      const command = `${"a".repeat(pad)}${"😀".repeat(2500)}`;
      const m = layoutApprovalMessage(bash(command), T);
      expect(m.denyOnly).toBe(true);
      expect(LONE_SURROGATE.test(m.text)).toBe(false);
      expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    }
  });

  it("C4 잘린 창은 어느 사유로 닫혀도 같은 지점에서 끊기고 한도를 넘지 않는다 (D4)", () => {
    const req = bash(`echo ${"q".repeat(6000)}`);
    const open = layoutApprovalMessage(req, T);
    for (const closedAs of CLOSINGS) {
      const closed = layoutApprovalMessage(req, T, closedAs);
      expect(closed.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      expect(closed.entities).toEqual(open.entities);
      expect(covered(closed.text, closed.entities)).toEqual(covered(open.text, open.entities));
      expect(closed.text.split("\n").at(-1)).toBe(T.closed[closedAs]);
    }
  });

  it("C5 잘리지 않은 블록 창은 닫혀도 엔티티가 같고 명령이 전부다", () => {
    const command = commandForLength(TELEGRAM_MAX_MESSAGE_LENGTH);
    const open = layoutApprovalMessage(bash(command), T);
    for (const closedAs of CLOSINGS) {
      const closed = layoutApprovalMessage(bash(command), T, closedAs);
      expect(closed.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      expect(closed.entities).toEqual(open.entities);
      expect(covered(closed.text, closed.entities)).toEqual([command]);
    }
  });

  it("C6 경로만으로 한도를 넘는 창은 명령 자리가 없어도 승인할 수 없는 창이다", () => {
    const paths = Array.from({ length: 200 }, (_, i) => `/outside/very/long/folder/name/number/${i}/file.txt`);
    const m = layoutApprovalMessage(bash(`echo ${"p".repeat(100)}`, paths), T);
    expect(m.denyOnly).toBe(true);
    // T-1394: the path lines yield, so the command now fits as its code block.
    expect(m.entities).toHaveLength(1);
  });

  it("PM-05 잘린 긴 bash 명령 창도 도구·접근 종류·경로를 보인다", () => {
    const m = layoutApprovalMessage(bash(`echo ${"r".repeat(6000)}`, ["/outside/a", "/outside/b"]), T);
    expect(m.denyOnly).toBe(true);
    expect(m.text).toContain(T.title("bash", T.modeLabel.write));
    expect(m.text).toContain(`• [${T.modeLabel.write}] /outside/a`);
    expect(m.text).toContain(`• [${T.modeLabel.write}] /outside/b`);
  });
});

/** 기록하는 키보드로 창 하나를 연다. */
async function openWindow(req: ApprovalRequest) {
  const buttons: Array<{ label: string; data: string }> = [];
  vi.mocked(InlineKeyboard).mockImplementationOnce(function () {
    const kb = {
      text: (label: string, data: string) => {
        buttons.push({ label, data });
        return kb;
      },
      row: () => kb,
    };
    return kb as never;
  });
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 5 }),
    editMessageText: vi.fn().mockResolvedValue(true),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const approvals = new TelegramApprovals(api as never, logger as never, telegramText("ko"));
  const pending = approvals.requestForSession(key, req, new AbortController().signal)!;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { api, approvals, pending, buttons, logger };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const CUT = bash(`echo ${"s".repeat(6000)}`);
/** T-1939: 승인 창은 판단 대상의 주소를 Telegram 이 불러오지 않게 보낸다. */
const OFF = { link_preview_options: { is_disabled: true } };

describe("TelegramApprovals — 잘린 창은 거부만 (T-1389 X)", () => {
  it("X1 버튼은 거부 하나뿐이다", async () => {
    const { approvals, pending, buttons } = await openWindow(CUT);
    expect(buttons.map((b) => b.data.split(":")[2])).toEqual(["deny"]);
    expect(buttons[0]!.label).toBe(T.buttonLabel.deny);
    approvals.cancel(key);
    await pending;
  });

  it("X2 텍스트 yes 는 소비되고 거부로 닫히며, 창은 거부 줄로 고쳐지고 로그 answer 는 deny", async () => {
    const { api, approvals, pending, logger } = await openWindow(CUT);
    expect(approvals.answerText(key, "yes")).toBe(true);
    await expect(pending).resolves.toBe("deny");
    await flush();
    const body = api.editMessageText.mock.calls[0]![2] as string;
    expect(body.split("\n").at(-1)).toBe(T.closed.deny);
    expect(logger.info).toHaveBeenCalledWith("telegram.bash_confirm.answered", { chatId: CHAT, answer: "deny" });
  });

  it("X3 조작한 once·session·persistent·폴더 콜백도 거부로 닫힌다", async () => {
    for (const forged of ["once", "session", "persistent", "session-folder", "persistent-folder"] as const) {
      const { approvals, pending, buttons } = await openWindow(CUT);
      const id = buttons[0]!.data.split(":")[1]!;
      expect(approvals.answerButton(id, forged)).toBe(true);
      await expect(pending).resolves.toBe("deny");
    }
  });

  it("X4 no 는 거부", async () => {
    const { approvals, pending } = await openWindow(CUT);
    expect(approvals.answerText(key, "no")).toBe(true);
    await expect(pending).resolves.toBe("deny");
  });
});

describe("TelegramApprovals — 보낼 때와 닫을 때의 엔티티 (T-1389 E)", () => {
  it("E1 블록 창은 보낼 때와 닫을 때 같은 pre 엔티티를 건넨다", async () => {
    const req = bash(`echo ${"t".repeat(200)}`);
    const { api, approvals, pending, buttons } = await openWindow(req);
    const sent = api.sendMessage.mock.calls[0]![2] as { entities?: unknown; reply_markup?: unknown };
    expect(sent.reply_markup).toBeDefined();
    const expected = layoutApprovalMessage(req, T).entities;
    expect(sent.entities).toEqual(expected);
    expect(buttons.map((b) => b.data.split(":")[2])).toEqual(["once", "session", "persistent", "deny"]);
    approvals.answerButton(buttons[0]!.data.split(":")[1]!, "once");
    await expect(pending).resolves.toBe("once");
    await flush();
    const edit = api.editMessageText.mock.calls[0]!;
    expect(sent).toMatchObject(OFF);
    expect(edit[3]).toStrictEqual({ entities: expected, ...OFF });
  });

  it("E2 짧은 명령 창은 두 호출 모두 entities 키 자체가 없다", async () => {
    const { api, approvals, pending } = await openWindow(bash("echo hi > /outside/x"));
    expect(api.sendMessage.mock.calls[0]![2]).not.toHaveProperty("entities");
    approvals.cancel(key);
    await pending;
    await flush();
    expect(api.sendMessage.mock.calls[0]![2]).toMatchObject(OFF);
    expect(api.editMessageText.mock.calls[0]![3]).toStrictEqual(OFF);
  });
});

describe("TelegramApprovals — 승인 창에는 링크 미리보기가 없다 (T-1939)", () => {
  const url = "https://www.icann.org/";
  const kinds: Array<[string, ApprovalRequest]> = [
    [
      "browser",
      {
        kind: "browser",
        toolName: "browser_open",
        mode: "read",
        scopes: ["once"],
        browser: { site: "www.icann.org", window: "anonymous" },
      },
    ],
    [
      "browser-action",
      {
        kind: "browser-action",
        toolName: "browser_click",
        mode: "read",
        scopes: ["once"],
        browserAction: { site: "www.icann.org", action: "click", element: { kind: "link", label: url } },
      },
    ],
    ["bash", bash(`curl ${url} > /outside/x`)],
    [
      "cron",
      {
        kind: "cron",
        toolName: "cron_create",
        mode: "write",
        scopes: ["once"],
        cron: { project: "news", schedule: "매일 08:00", prompt: `${url} 를 읽어 줘`, purpose: "skip-dry-run" },
      },
    ],
    [
      "project",
      {
        kind: "project",
        toolName: "project_create",
        mode: "write",
        scopes: ["once"],
        project: { action: "create", name: "news", purpose: url },
      },
    ],
  ];

  it.each(kinds)("T-1939 %s 창은 보낼 때도 닫을 때도 미리보기를 끈다", async (_kind, req) => {
    const { api, approvals, pending } = await openWindow(req);
    expect(api.sendMessage.mock.calls[0]![2]).toMatchObject(OFF);
    approvals.cancel(key);
    await pending;
    await flush();
    expect(api.editMessageText.mock.calls[0]![3]).toMatchObject(OFF);
  });
});

// ── T-1394: 경로 줄이 한도를 넘으면 앞에서부터 들어가는 만큼만, 숨긴 수를 밝히고 거부만 ──
// 케이스 P.

const manyPaths = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `/outside/very/long/folder/name/number/${i}/file.txt`);
const pathLine = (path: string): string => `• [${T.modeLabel.write}] ${path}`;
const pathLines = (text: string): string[] => text.split("\n").filter((line) => line.startsWith("• ["));
const fileReq = (paths: readonly string[]): ApprovalRequest => ({
  kind: "path",
  toolName: "write_file",
  mode: "write",
  accesses: paths.map((path) => ({ path, mode: "write" as const })),
  scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
  folder: "/outside",
});
const CUT_MARK = "경로가 많아";

/** 보이는 경로 줄이 입력 앞 s 개와 같고 그 바로 아래 pathsCut(s, total - s) 줄이 있음을 확인하고 s 를 돌려준다. */
function expectPathsCut(text: string, paths: readonly string[]): number {
  const shown = pathLines(text);
  const s = shown.length;
  expect(s).toBeGreaterThanOrEqual(1);
  expect(s).toBeLessThan(paths.length);
  expect(shown).toEqual(paths.slice(0, s).map(pathLine));
  const lines = text.split("\n");
  expect(lines[lines.indexOf(shown.at(-1)!) + 1]).toBe(T.pathsCut(s, paths.length - s));
  return s;
}

describe("layoutApprovalMessage — 경로 많은 창 (T-1394 P)", () => {
  it("P1 한도 안이면 경로 줄 전부, 숨김 안내 없음, 승인할 수 있다", () => {
    let k = 1;
    while (layoutApprovalMessage(bash("echo hi", manyPaths(k + 1)), T).text.length <= TELEGRAM_MAX_MESSAGE_LENGTH - 200) k++;
    const paths = manyPaths(k);
    const m = layoutApprovalMessage(bash("echo hi", paths), T);
    expect(pathLines(m.text)).toEqual(paths.map(pathLine));
    expect(m.text).not.toContain(CUT_MARK);
    expect(m.denyOnly).toBe(false);
    expect(m.text.split("\n").at(-1)).toBe(T.howToAnswer);
  });

  it("P2 경로만으로 넘는 bash 창은 앞 경로·숨김 줄·명령 블록 전부, 거부만", () => {
    const paths = manyPaths(200);
    const command = `echo ${"p".repeat(100)}`;
    const m = layoutApprovalMessage(bash(command, paths), T);
    expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(m.denyOnly).toBe(true);
    expectPathsCut(m.text, paths);
    expect(covered(m.text, m.entities)).toEqual([command]);
    expect(m.text).not.toContain("명령이 길어");
    expect(m.text.split("\n").at(-1)).toBe(T.commandCutHowToAnswer);
    expect(m.text).not.toContain(T.howToAnswer);
  });

  it("P3 경로만으로 넘는 파일 도구 창도 같은 규칙 — 명령 없음, 엔티티 없음", () => {
    const paths = manyPaths(200);
    const m = layoutApprovalMessage(fileReq(paths), T);
    expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(m.denyOnly).toBe(true);
    expect(m.entities).toEqual([]);
    expectPathsCut(m.text, paths);
    expect(m.text.split("\n").at(-1)).toBe(T.commandCutHowToAnswer);
  });

  it("P4 보이는 경로 수는 가장 긴 마지막 줄로 재어 한도 안에서 가능한 최대다 (D2)", () => {
    const maxLast = Math.max(...[T.howToAnswer, T.commandCutHowToAnswer, ...CLOSINGS.map((c) => T.closed[c])].map((l) => l.length));
    for (const req of [bash(`echo ${"p".repeat(100)}`, manyPaths(200)), fileReq(manyPaths(200))]) {
      const open = layoutApprovalMessage(req, T);
      const s = pathLines(open.text).length;
      const base = open.text.length - T.commandCutHowToAnswer.length + maxLast;
      expect(base).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      const oneMore = base + pathLine(manyPaths(200)[s]!).length + 1 + T.pathsCut(s + 1, 199 - s).length - T.pathsCut(s, 200 - s).length;
      expect(oneMore).toBeGreaterThan(TELEGRAM_MAX_MESSAGE_LENGTH);
    }
  });

  it("P5 경로 1줄로도 명령이 안 들어가면 경로 1줄·숨김 줄·명령 자르기 줄이 함께", () => {
    const paths = manyPaths(200);
    const command = `echo ${"r".repeat(6000)}`;
    const m = layoutApprovalMessage(bash(command, paths), T);
    expect(pathLines(m.text)).toEqual([pathLine(paths[0]!)]);
    expect(m.text).toContain(T.pathsCut(1, 199));
    const [shown] = covered(m.text, m.entities);
    expect(command.startsWith(shown!)).toBe(true);
    expect(m.text).toContain(T.commandCut(Array.from(shown!).length, Array.from(command).length));
    expect(m.denyOnly).toBe(true);
    expect(m.text.split("\n").at(-1)).toBe(T.commandCutHowToAnswer);
    expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(LONE_SURROGATE.test(m.text)).toBe(false);
  });

  it("P6 어느 사유로 닫혀도 열린 창과 같은 경로·숨김 줄·엔티티, 한도 안 (D2)", () => {
    const reqs = [
      bash(`echo ${"p".repeat(100)}`, manyPaths(200)),
      fileReq(manyPaths(200)),
      bash(`echo ${"r".repeat(6000)}`, manyPaths(200)),
    ];
    for (const req of reqs) {
      const open = layoutApprovalMessage(req, T);
      const cutLine = open.text.split("\n").find((line) => line.includes(CUT_MARK));
      for (const closedAs of CLOSINGS) {
        const closed = layoutApprovalMessage(req, T, closedAs);
        expect(closed.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
        expect(pathLines(closed.text)).toEqual(pathLines(open.text));
        expect(closed.text.split("\n").find((line) => line.includes(CUT_MARK))).toBe(cutLine);
        expect(closed.entities).toEqual(open.entities);
        expect(closed.text.split("\n").at(-1)).toBe(T.closed[closedAs]);
      }
    }
  });

  it("P7 한글·이모지 경로도 줄 단위로만 빠지고 한도 안, 짝 잃은 서로게이트 없음", () => {
    const paths = Array.from({ length: 300 }, (_, i) => `/밖/폴더😀/${"가".repeat(40)}/${i}.txt`);
    const m = layoutApprovalMessage(bash("echo hi", paths), T);
    expect(m.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(LONE_SURROGATE.test(m.text)).toBe(false);
    expectPathsCut(m.text, paths);
    expect(m.denyOnly).toBe(true);
  });

  it("PM-05 경로가 많은 승인 창도 도구·접근 종류·경로를 보이고 나머지 수를 밝힌다", () => {
    for (const [req, tool] of [
      [bash("echo hi", manyPaths(200)), "bash"],
      [fileReq(manyPaths(200)), "write_file"],
    ] as const) {
      const m = layoutApprovalMessage(req, T);
      expect(m.text).toContain(T.title(tool, T.modeLabel.write));
      const s = expectPathsCut(m.text, manyPaths(200));
      expect(m.text).toContain(T.pathsCut(s, 200 - s));
    }
  });

  it("P9 문구 — ko·en 이 숫자를 담고 자리표시가 남지 않는다", () => {
    const ko = telegramText("ko").approval.pathsCut(3, 197);
    const en = telegramText("en").approval.pathsCut(3, 197);
    expect(ko).toBe("⚠️ 경로가 많아 앞 3개만 보입니다(외 197개). 전체를 볼 수 없어 여기서는 승인할 수 없습니다.");
    for (const s of [ko, en]) {
      expect(s).toContain("3");
      expect(s).toContain("197");
      expect(s).not.toContain("{{");
    }
    expect(en).not.toBe(ko);
    expect(/[가-힣]/.test(en)).toBe(false);
  });
});

describe("TelegramApprovals — 경로를 숨긴 창은 거부만 (T-1394 PX)", () => {
  const MANY = bash("echo hi", manyPaths(200));

  it("P8 창이 실제로 보내지고 버튼은 거부 하나, 전송 실패 경고 없음", async () => {
    const { api, approvals, pending, buttons, logger } = await openWindow(MANY);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const body = api.sendMessage.mock.calls[0]![1] as string;
    expect(body.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    expect(body).toContain(CUT_MARK);
    expect(buttons.map((b) => b.data.split(":")[2])).toEqual(["deny"]);
    expect(buttons[0]!.label).toBe(T.buttonLabel.deny);
    expect(logger.warn).not.toHaveBeenCalledWith("telegram.approval.send_failed", expect.anything());
    approvals.cancel(key);
    await expect(pending).resolves.toBe("deny");
  });

  it("P10 yes·조작 콜백·no 모두 거부로 닫히고 unavailable 이 아니다", async () => {
    for (const req of [MANY, fileReq(manyPaths(200))]) {
      const typed = await openWindow(req);
      expect(typed.approvals.answerText(key, "yes")).toBe(true);
      await expect(typed.pending).resolves.toBe("deny");
      await flush();
      const edited = typed.api.editMessageText.mock.calls[0]![2] as string;
      expect(edited.split("\n").at(-1)).toBe(T.closed.deny);

      for (const forged of ["once", "session", "persistent", "session-folder", "persistent-folder"] as const) {
        const w = await openWindow(req);
        const id = w.buttons[0]!.data.split(":")[1]!;
        expect(w.approvals.answerButton(id, forged)).toBe(true);
        await expect(w.pending).resolves.toBe("deny");
      }

      const no = await openWindow(req);
      expect(no.approvals.answerText(key, "no")).toBe(true);
      await expect(no.pending).resolves.toBe("deny");
    }
  });
});
