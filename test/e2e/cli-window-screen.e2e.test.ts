/**
 * T-2198 — `sponge chat` 창의 **화면**을 실제 조립으로 본다: 실제 Gateway(모델만 대본) + 실제 `WsReplClient` + 실제
 * `assembleCliRepl` + 실제 `InkRenderer`. 키는 가짜 stdin 으로 넣고, 쓴 바이트를 화면 모형(`TerminalScreen`)에 먹여 스크롤백까지
 * 읽는다. `cli-repl-assembly.e2e.test.ts` 는 조립이 렌더러를 부른 순서를 보고, 이 파일은 그 결과로 화면에 남는 줄을 본다.
 *
 * 예전에는 사람이 tmux 로 봤다(TC-CHAT-31·32·48, TC-SLASH-08, TC-GW-ROUTE-03 의 첫 예약, TC-GW-ROUTE-04 — 이 파일로 옮기고
 * 폐기). 단언 옆 `[키]` 는 옮긴 기대값 한 줄을 가리킨다.
 *
 * "안 뜬다"는 같은 창에서 그 뒤에 오는 줄이 그려진 다음에만 단언한다. 실제 모델의 판단은 여기서 보지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { RenderOptions } from "ink";
import stringWidth from "string-width";
import { afterAll, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
  // chalk 는 불러올 때 색을 켤지 정한다 — 경고색을 보려면 ink 보다 먼저 켠다.
  const colour = process.env["FORCE_COLOR"];
  process.env["FORCE_COLOR"] = "1";
  return { colour, terminal: undefined as unknown };
});
vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return {
    ...actual,
    // 제품이 준 옵션은 그대로 두고 터미널만 더한다.
    render: (node: Parameters<typeof actual.render>[0], options: RenderOptions) =>
      actual.render(node, { ...options, ...(harness.terminal as Partial<RenderOptions>) }),
  };
});

import { InkRenderer } from "../../src/adapters/channels/cli/ink-renderer.js";
import { cliText } from "../../src/adapters/channels/cli/cli-text.js";
import { ENTER_GUARD_MS } from "../../src/adapters/channels/cli/components/ConfirmDialog.js";
import { WsReplClient } from "../../src/adapters/channels/cli/ws-repl-client.js";
import { APPROVAL_TIMEOUT_MS } from "../../src/contracts/security/approval.js";
import { ownerCommandText } from "../../src/core/commands/owner-command-text.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { assembleCliRepl, createWindowKey } from "../../src/entrypoints/cli/repl-assembly.js";
import { startGateway } from "../../src/entrypoints/gateway/start.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { failureOf, type Booted } from "../helpers/gateway-boot.js";
import { logsOf, useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";
import { TerminalScreen } from "../helpers/terminal-screen.js";

afterAll(() => {
  if (harness.colour === undefined) delete process.env["FORCE_COLOR"];
  else process.env["FORCE_COLOR"] = harness.colour;
});

const scripted = useScriptedGateway();
const PROJECT_TEXT = ownerCommandText("ko").project;
const CONFIRM_TEXT = cliText("ko").confirm;
const WAIT = { timeout: 20_000, interval: 25 };
const ENTER = "\r";
const ESC = "\u001b";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
// eslint-disable-next-line no-control-regex
const ERASES = /\u001b\[[23]J/;
const keyOf = (projectId: string): string => storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });
const count = (text: string, part: string): number => text.split(part).length - 1;

/** `sponge chat` 창 하나 — 진입점과 같은 순서(조립 → 접속 → 첫 `session.init`)로 연다. */
async function openWindow(app: Booted, columns = 200) {
  const rows = 60;
  const noop = (): void => {};
  const stdout = Object.assign(new PassThrough(), { columns, rows, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop });
  let screen = new TerminalScreen(rows, columns);
  /** 쓴 덩어리 그대로 — 색과, 한 번 그려졌다 지워진 것을 본다. */
  const writes: string[] = [];
  stdout.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    writes.push(text);
    screen.write(text);
  });
  harness.terminal = { stdout, stdin, patchConsole: false, interactive: true };
  const client = new WsReplClient({ locale: "ko", windowKey: createWindowKey() });
  const exit = vi.fn();
  const repl = assembleCliRepl({
    client,
    createRenderer: (handlers) => new InkRenderer({ ...handlers, locale: "ko", model: "claude-x", version: "0.0.0" }),
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    cwd: () => "/tmp",
    homeDir: "/nonexistent-home",
    platform: process.platform,
    columns: () => stdout.columns,
    exit,
  });
  scripted.cleanups.push(() => {
    repl.renderer.stop?.();
    client.close();
  });
  await client.connect({ url: `ws://127.0.0.1:${String(app.port)}`, callbacks: repl.callbacks });
  repl.applySessionInit(await client.sessionInit("/tmp", undefined, { wantsRecent: true }));

  const all = (): string => screen.all().join("\n");
  const visible = (): string => screen.screen().join("\n");
  const shows = (text: string): Promise<void> => vi.waitFor(() => expect(all()).toContain(text), WAIT);
  await shows("❯");
  const press = (keys: string): void => void stdin.write(keys);
  /** 입력줄에 지금 있는 글 — 보낸 줄도 `❯` 로 시작하므로 맨 아래 것이다. */
  const draft = (): string | undefined => screen.screen().findLast((line) => line.startsWith("❯"))?.slice(1).trim();
  /** 글을 치고, 입력줄에 보인 뒤 Enter 를 따로 보낸다. */
  const enter = async (text: string): Promise<void> => {
    await vi.waitFor(() => expect(draft()).toBe(""), WAIT);
    press(text);
    await vi.waitFor(() => expect(draft()).toBe(text), WAIT);
    press(ENTER);
  };
  /** `enter` 뒤 입력줄이 빌 때까지. */
  const submit = async (text: string): Promise<void> => {
    await enter(text);
    await vi.waitFor(() => expect(draft()).not.toBe(text), WAIT);
  };
  /** 입력줄 표시가 바뀌는 글(`!명령`) — 친 글의 끝이 보인 뒤 Enter. */
  const type = async (text: string, tail: string): Promise<void> => {
    press(text);
    await vi.waitFor(() => expect(visible()).toContain(tail), WAIT);
    press(ENTER);
  };
  return {
    type, client, all, visible, draft, shows, press, submit, writes, stdout,
    lines: () => screen.all(),
    /** 표 한 장이 새로 그려질 때까지 — 앞서 온 것은 모두 그려졌다는 표지로도 쓴다. */
    table: async (): Promise<void> => {
      const before = count(all(), PROJECT_TEXT.tableFooter);
      await submit("/project list");
      await vi.waitFor(() => expect(count(all(), PROJECT_TEXT.tableFooter)).toBeGreaterThan(before), WAIT);
    },
    /** 폭을 바꾸고 다 다시 그려질 때까지. 터미널 모형은 줄을 다시 접지 못하므로 새 폭의 빈 화면에서 잇는다. */
    resizeColumns: async (next: number): Promise<void> => {
      const tables = count(all(), PROJECT_TEXT.tableFooter);
      screen = new TerminalScreen(rows, next);
      stdout.columns = next;
      stdout.emit("resize");
      await vi.waitFor(() => expect(count(all(), PROJECT_TEXT.tableFooter)).toBe(tables), WAIT);
      await vi.waitFor(() => expect(draft()).toBe(""), WAIT);
    },
    /**
     * `/exit` — 창이 끝나고 Gateway 가 끊김을 알 때까지. 열려 있거나 `watcher` 가 있는 프로젝트는 지울 수 없다고 답하므로,
     * `watcher` 를 `parking` 으로 옮기고 `project` 가 지울 수 있게 되기를 기다린다.
     */
    leave: async (project: string, watcher: ScriptedClient, parking: string): Promise<void> => {
      await currentProject(watcher, parking);
      expect(await deletable(watcher, project)).toBe(false);
      await enter("/exit");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), WAIT);
      await vi.waitFor(async () => expect(await deletable(watcher, project)).toBe(true), WAIT);
    },
  };
}
type Window = Awaited<ReturnType<typeof openWindow>>;

async function deletable(client: ScriptedClient, name: string): Promise<boolean | undefined> {
  const response = await client.request("project.list", {});
  const entries = (response["payload"] as { entries: Array<{ name: string; deletable?: boolean }> }).entries;
  return entries.find((entry) => entry.name === name)?.deletable;
}

async function newProject(client: ScriptedClient, name: string, purpose?: string): Promise<void> {
  expect(failureOf(await client.request("project.new", { name, ...(purpose !== undefined ? { purpose } : {}) }))).toBeUndefined();
}

/** 다음에 여는 창이 들어갈 프로젝트를 정한다. */
async function currentProject(client: ScriptedClient, name: string): Promise<void> {
  expect(failureOf(await client.request("project.use", { name }))).toBeUndefined();
}

/** 그 프로젝트 대화에 답 하나를 남긴다. */
async function talk(client: ScriptedClient, name: string, answer: string): Promise<void> {
  scripted.replyWith(answer);
  await scripted.run(client, keyOf(name));
}

/**
 * 확인창은 뜬 직후의 Enter 를 버린다(T-1159). 그 시간이 지난 뒤 누른다.
 * `closed` 는 확인창에만 있는 글이다 — 답 뒤에 나오는 결과 줄에도 있으면 닫힘 판정이 그 줄과 경쟁한다.
 */
async function answerDialog(window: Window, keys: string, closed: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ENTER_GUARD_MS * 2));
  expect(window.visible()).toContain(closed);
  window.press(keys);
  await vi.waitFor(() => expect(window.visible()).not.toContain(closed), WAIT);
}

const jobsOf = (app: Booted, projectId: string): unknown[] => {
  const file = dataLayout(app.dataDir).projectState(projectId).cronFile;
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { jobs: unknown[] }).jobs : [];
};

describe("창 화면 — 답 없는 승인 창 (옛 TC-CHAT-31)", () => {
  it("CHAT-31 마감이 지나면 창이 닫히고 점검 후 등록하며, 이어 친 글은 새 턴이다", async () => {
    // 승인 마감만 붙잡아 직접 발화한다 — 같은 길이의 다른 한도(시스템 작업)가 있어 건 자리로 가른다. 나머지 타이머는 진짜다.
    const deadlines: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== APPROVAL_TIMEOUT_MS || !new Error().stack?.includes("approval-router")) return realSetTimeout(run, ms, ...(rest as []));
      deadlines.push(run);
      return realSetTimeout(() => undefined, 0);
    }) as typeof setTimeout);

    scripted.cleanups.push(() => timers.mockRestore());

    const { app } = await scripted.launch();
    const window = await openWindow(app);
    scripted.queue([{ name: "cron_create", input: { prompt: "오늘 할 일을 정리해줘", when: "0 9 * * *", recurring: true } }]);
    await window.submit("매일 아침 9시 예약을 만들어줘");
    const title = CONFIRM_TEXT.skipDryRunTitle("alpha");
    await window.shows(title);
    expect(window.visible()).toContain(CONFIRM_TEXT.skipDryRunOnce); // [CHAT-31:창]
    expect(APPROVAL_TIMEOUT_MS).toBe(120_000);
    expect(deadlines).toHaveLength(1);
    expect(jobsOf(app, "alpha")).toEqual([]);

    // 점검 run 과 등록 run 의 글 답이 하나씩이다.
    scripted.replyWith("점검답-41");
    scripted.replyWith("등록답-42");
    deadlines[0]!();
    const timedOut = "⌛ 답이 없어 사전 점검을 하고 진행합니다.";
    await window.shows(timedOut);
    await window.shows("등록답-42");
    expect(window.visible()).not.toContain(title); // [CHAT-31:마감]
    expect(window.visible()).not.toContain(CONFIRM_TEXT.skipDryRunOnce);
    expect(count(window.all(), timedOut)).toBe(1);
    expect(window.all()).not.toContain("다른 창에서 이 승인에 답했습니다.");
    expect(logsOf(app, "cron.dry_run.done")).toHaveLength(1); // [CHAT-31:등록]
    expect(logsOf(app, "cron.job.registered")).toHaveLength(1);
    expect(jobsOf(app, "alpha")).toHaveLength(1);

    const before = scripted.requests().length;
    scripted.replyWith("새턴답-43");
    await window.submit("안녕");
    await window.shows("새턴답-43"); // [CHAT-31:입력]
    expect(scripted.requests()).toHaveLength(before + 1);
    expect(JSON.stringify(scripted.requests().at(-1)!.messages.at(-1))).toContain("안녕");
    expect(deadlines).toHaveLength(1);
  });
});

describe("창 화면 — 프로젝트 전환 (옛 TC-CHAT-32)", () => {
  it("CHAT-32 옮기면 그 프로젝트의 대화만 남고, 같은 이름·없는 이름은 화면을 두며, 새 프로젝트의 초안은 지워지지 않는다", async () => {
    const { app, client } = await scripted.launch();
    await talk(client, "alpha", "알파답-11");
    await newProject(client, "beta");
    await talk(client, "beta", "베타답-12");
    await newProject(client, "empty");
    await currentProject(client, "alpha");
    const window = await openWindow(app);
    await window.shows("알파답-11");
    const rowOf = (text: string): number => window.lines().findIndex((line) => line.includes(text));
    const switched = (name: string): string => PROJECT_TEXT.switched(name, undefined).split(".")[0]!;

    await window.submit("/project use beta");
    await window.shows(switched("beta"));
    expect(window.all()).not.toContain("알파답-11"); // [CHAT-32:1]
    expect(rowOf("베타답-12")).toBeGreaterThan(-1);
    expect(rowOf(switched("beta"))).toBeGreaterThan(rowOf("베타답-12"));

    await window.submit("/project use empty");
    await window.shows(switched("empty"));
    expect(window.all()).not.toContain("알파답-11"); // [CHAT-32:2]
    expect(window.all()).not.toContain("베타답-12");
    expect(window.all()).not.toContain(switched("beta"));

    // 빈 화면의 "그대로"는 비어서 참이 된다 — 턴 하나를 만들고 본다.
    scripted.replyWith("빈곳답-13");
    await window.submit("첫마디-13");
    await window.shows("빈곳답-13");
    await window.submit("/project use empty");
    await vi.waitFor(() => expect(count(window.all(), switched("empty"))).toBe(2), WAIT);
    const kept = [switched("empty"), "첫마디-13", "빈곳답-13"].map(rowOf);
    expect(kept).not.toContain(-1); // [CHAT-32:3]
    expect(kept).toEqual([...kept].sort((a, b) => a - b));
    expect(window.lines().findLastIndex((line) => line.includes(switched("empty")))).toBeGreaterThan(kept[2]!);

    await window.submit("/project use nope");
    await window.shows(PROJECT_TEXT.reasons.notFound("nope"));
    expect([switched("empty"), "첫마디-13", "빈곳답-13"].map(rowOf)).toEqual(kept); // [CHAT-32:4]
    expect(count(window.all(), "프로젝트로 옮겼어요")).toBe(2);

    await window.submit("/project use alpha");
    await window.shows("알파답-11");
    await window.shows(switched("alpha"));
    scripted.replyWith("초안답-14");
    await window.submit("/project new p36");
    await window.shows("초안답-14");
    await vi.waitFor(() => expect(window.client.currentSessionKey()).toBe(keyOf("p36")), WAIT);
    const order = ["'p36'", PROJECT_TEXT.drafting, "초안답-14"].map(rowOf);

    // 초안 답이 보인 것을 확인한 뒤 다음 글 — 그 요청이 초안 답을 이전 대화로 싣는다.
    scripted.replyWith("이음답-15");
    await window.submit("안녕");
    await window.shows("이음답-15");
    expect(window.all()).not.toContain("알파답-11"); // [CHAT-32:5]
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const drawn = window.writes.findIndex((chunk) => chunk.includes("초안답-14"));
    expect(window.writes.slice(drawn + 1).filter((chunk) => ERASES.test(chunk))).toEqual([]);
    expect(count(window.all(), "초안답-14")).toBe(1); // [CHAT-32:6]
    expect(JSON.stringify(scripted.requests().at(-1)!.messages)).toContain("초안답-14");
    expect(JSON.stringify(scripted.requests().at(-1)!.messages)).not.toContain("알파답-11");
  });
});

describe("창 화면 — 못 받은 알림 보관함 (옛 TC-CHAT-48)", () => {
  it("CHAT-48 깨진 보관함은 다음 창에 한 번, 못 읽는 보관함은 Gateway 를 켤 때마다 한 번 알린다", async () => {
    const { app, client } = await scripted.launch();
    await newProject(client, "beta");
    const openAlpha = async (watcher?: ScriptedClient): Promise<Window> => {
      if (watcher) await currentProject(watcher, "alpha");
      // 경로까지 한 줄에 들도록 넓게 연다.
      const window = await openWindow(app, 400);
      expect(window.client.currentSessionKey()).toBe(keyOf("alpha"));
      return window;
    };
    const inbox = dataLayout(app.dataDir).projectState("alpha").missedInboxFile;
    const broken = '{"items":[{"bogus":1},{"bogus":2}],"dropped":0}';
    fs.writeFileSync(inbox, broken);
    const LOST = "⚠️ 못 받은 알림 보관함이 깨져 있어 알림 2건을 잃었습니다. 깨진 파일은 ";

    const first = await openAlpha(client);
    await first.table();
    expect(count(first.all(), LOST)).toBe(1); // [CHAT-48:손상]
    expect(first.all()).not.toContain("놓친 결과");
    // 배너의 명령 안내 바로 아래 — 그보다 앞선 알림이 없다.
    const below = first.lines().slice(first.lines().findIndex((line) => line.startsWith("/help ·")) + 1);
    expect(below.find((line) => line.trim() !== "")).toContain(LOST);
    const notice = first.lines().find((line) => line.includes(LOST))!;
    const backup = notice.slice(notice.indexOf(LOST) + LOST.length).split(" 에 옮겨")[0]!;
    expect(path.dirname(backup)).toBe(path.dirname(inbox));
    expect(fs.readFileSync(backup, "utf8")).toBe(broken);
    expect(fs.existsSync(inbox)).toBe(false);
    const RED = "\u001b[31m";
    const colourBefore = (text: string): string | undefined => {
      const chunk = first.writes.find((written) => written.includes(text))!;
      // eslint-disable-next-line no-control-regex
      return chunk.slice(0, chunk.indexOf(text)).match(/\u001b\[\d+m/g)?.at(-1);
    };
    expect(colourBefore("⚠️ 못 받은")).toBe(RED); // [CHAT-48:색]
    expect(colourBefore(PROJECT_TEXT.tableFooter)).not.toBe(RED);
    await first.leave("alpha", client, "beta");

    const again = await openAlpha(client);
    await again.table();
    expect(again.all()).not.toContain("보관함"); // [CHAT-48:손상재열기]
    await again.leave("alpha", client, "beta");

    const empty = '{"items":[],"dropped":0}';
    const UNREADABLE = "⚠️ 못 받은 알림 보관함을 읽을 수 없어";
    // 원문이 남는 파일 — root 는 권한이 막히지 않아, 그때는 보관함 자리를 폴더로 만들고(읽기가 EISDIR) 원문을 그 안에 둔다(T-2333).
    let kept = inbox;
    fs.writeFileSync(inbox, empty);
    fs.chmodSync(inbox, 0o000);
    scripted.cleanups.push(() => fs.chmodSync(kept, 0o600));
    if (process.getuid?.() === 0) {
      fs.rmSync(inbox);
      fs.mkdirSync(inbox);
      kept = path.join(inbox, "kept");
      fs.writeFileSync(kept, empty);
    }
    expect(() => fs.readFileSync(inbox), "읽기가 실제로 막혀야 한다").toThrow();
    const noticesIn = async (watcher: ScriptedClient | undefined): Promise<number> => {
      const window = await openAlpha(watcher);
      await window.table();
      if (watcher) await window.leave("alpha", watcher, "beta");
      return count(window.all(), UNREADABLE);
    };
    expect(await noticesIn(client)).toBe(1); // [CHAT-48:권한]
    expect(await noticesIn(client)).toBe(0);
    await currentProject(client, "alpha");
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    const second = await startGateway({ exit: () => undefined, stderr: () => undefined });
    scripted.cleanups.push(async () => {
      await second.shutdown({ reason: "signal", signal: "SIGTERM" });
      await second.dispose();
    });
    expect(await noticesIn(undefined)).toBe(1);
    fs.chmodSync(kept, 0o600);
    expect(fs.readFileSync(kept, "utf8")).toBe(empty);
  });
});

describe("창 화면 — /project 피커·표·삭제 (옛 TC-SLASH-08)", () => {
  it("SLASH-08 표가 폭에 맞고, 피커로 전환하고, 삭제는 아니오가 골라진 확인창을 거친다", async () => {
    const { app, client } = await scripted.launch();
    await newProject(client, "daily");
    await newProject(client, "crawl", "뉴스를 모아 정리한다");
    await newProject(client, "tc_del");
    const projectMd = path.join(dataLayout(app.dataDir).projectHome("crawl"), "PROJECT.md");
    fs.writeFileSync(projectMd, fs.readFileSync(projectMd, "utf8").replace("뉴스를 모아 정리한다", "뉴스를 모아 정리한다\n둘째 줄은 표에 없다"));
    await currentProject(client, "daily");
    const window = await openWindow(app, 160);
    const NAMES = ["alpha", "crawl", "daily", "tc_del"];
    const rows = (): string[] => {
      const lines = window.lines();
      const footer = lines.findLastIndex((line) => line.includes(PROJECT_TEXT.tableFooter));
      const header = lines.slice(0, footer).findLastIndex((line) => line.includes(PROJECT_TEXT.table.name) && line.includes(PROJECT_TEXT.table.jobs));
      return lines.slice(header, footer).filter((line) => line.trim() !== "");
    };
    const rowFor = (name: string): string => rows().slice(1).find((line) => new RegExp(`\\b${name}\\b`).test(line))!;

    await window.table();
    const { table } = PROJECT_TEXT;
    for (const label of [table.name, table.description, table.lastActive, table.jobs]) expect(rows()[0]).toContain(label); // [SLASH-08:1]
    expect(rows()).toHaveLength(1 + NAMES.length);
    expect(rows().filter((line) => line.includes("●"))).toEqual([rowFor("daily")]);
    expect(rowFor("crawl")).toContain("뉴스를 모아 정리한다");
    expect(window.all()).not.toContain("둘째 줄은");
    await window.resizeColumns(60);
    await window.table();
    expect(rows()).toHaveLength(1 + NAMES.length);
    for (const name of NAMES) expect(rowFor(name)).toBeDefined();
    for (const line of rows()) expect(stringWidth(line)).toBeLessThanOrEqual(60);
    expect(window.client.currentSessionKey()).toBe(keyOf("daily"));

    await window.resizeColumns(160);
    await window.submit("/project");
    await window.shows(PROJECT_TEXT.pickTitle);
    const picker = window.visible().split("\n");
    const titleAt = picker.findIndex((line) => line.includes(PROJECT_TEXT.pickTitle));
    expect(PROJECT_TEXT.pickHint).toBe("새로 만들기: /project new <이름> · 지우기: /project delete");
    expect(picker[titleAt + 1]).toContain(PROJECT_TEXT.pickHint); // [SLASH-08:2]
    expect(picker.slice(titleAt).filter((line) => line.includes("●")).map((line) => line.includes("daily"))).toEqual([true]);
    await pick(window, "crawl");
    await window.shows(PROJECT_TEXT.switched("crawl", undefined).split(".")[0]!);
    expect(window.client.currentSessionKey()).toBe(keyOf("crawl"));

    const home = dataLayout(app.dataDir).projectHome("tc_del");
    const question = "'tc_del' 프로젝트를 삭제하시겠습니까?";
    for (const [round, key] of [ENTER, ESC].entries()) {
      await window.submit("/project delete");
      await vi.waitFor(() => expect(window.visible()).toContain(PROJECT_TEXT.deletePick), WAIT);
      // 피커의 줄만 — 그 아래 입력 상자의 테두리에서 끊는다(상태줄에는 지금 프로젝트 이름이 있다).
      const options = window.visible().split(PROJECT_TEXT.deletePick)[1]!.split(/^─{10,}/m)[0]!.split("\n");
      expect(options.some((line) => /\btc_del\b/.test(line))).toBe(true); // [SLASH-08:3]
      expect(options.some((line) => /\bcrawl\b/.test(line))).toBe(false);
      expect(options.join("\n")).not.toContain(PROJECT_TEXT.pickHint);
      expect(count(window.all(), PROJECT_TEXT.deleteCurrentExcluded("crawl"))).toBe(round + 1);
      await pick(window, "tc_del");
      await vi.waitFor(() => expect(window.visible()).toContain(question), WAIT);
      expect(window.visible()).toContain("보관 폴더");
      expect(window.visible()).toContain("▶ 아니오");
      await answerDialog(window, key, question);
      await vi.waitFor(() => expect(count(window.all(), PROJECT_TEXT.deleteCancelled)).toBe(round + 1), WAIT);
      expect(fs.existsSync(home)).toBe(true);
    }

    const pickersBefore = window.writes.length;
    await window.submit("/project delete tc_del");
    await vi.waitFor(() => expect(window.visible()).toContain(question), WAIT);
    expect(window.writes.slice(pickersBefore).join("")).not.toContain(PROJECT_TEXT.deletePick); // [SLASH-08:4]
    await moveTo(window, UP, "▶ 예");
    await answerDialog(window, ENTER, question);
    const done = "프로젝트 'tc_del' 삭제 완료";
    await window.shows(done);
    await window.shows("같은 이름으로 다시 만들 수 있습니다.");
    // 보관 위치는 폭에 따라 다음 줄로 접힌다 — 접힌 자리를 잇는다.
    const archived = /옮겼습니다:([\s\S]*?)같은 이름으로/.exec(window.all().split(done)[1]!)![1]!.replace(/\s/g, "");
    expect(fs.existsSync(archived), archived).toBe(true);
    expect(fs.existsSync(home)).toBe(false);

    window.press("글자");
    await vi.waitFor(() => expect(window.draft()).toBe("글자"), WAIT); // [SLASH-08:5]
    window.press("\u007f\u007f");
    await vi.waitFor(() => expect(window.draft()).toBe(""), WAIT);
    await window.table();
    expect(rows()).toHaveLength(NAMES.length);
    expect(rowFor("tc_del")).toBeUndefined();
  });
});

/** `name` 이 골라질 때까지 화살표를 누른다 — 막 그려진 창은 아직 키를 받지 않을 수 있어 한 번으로 끝내지 않는다. */
async function moveTo(window: Window, key: string, name: string): Promise<void> {
  const selected = (): boolean => window.visible().split("\n").some((line) => /[▶>] /.test(line) && line.includes(name));
  await vi.waitFor(() => {
    if (selected()) return;
    window.press(key);
    throw new Error(`${name} 이 아직 골라지지 않았다\n${window.visible()}`);
  }, { ...WAIT, interval: 200 });
}

/** 열린 피커에서 `name` 을 골라 Enter. */
async function pick(window: Window, name: string): Promise<void> {
  await moveTo(window, DOWN, name);
  window.press(ENTER);
}

/** 이 창에서 `when` 에 한 번 도는 예약을 말로 걸고 `점검 없이 등록` 을 고른다. */
async function schedule(window: Window, when: Date): Promise<void> {
  scripted.queue([{ name: "cron_create", input: { name: "첫줄 알림", prompt: "PROJECT.md 첫 줄을 알려줘", when: when.toISOString() } }]);
  scripted.replyWith("예약했음-21");
  await window.submit("예약을 만들어줘");
  await vi.waitFor(() => expect(window.visible()).toContain(CONFIRM_TEXT.skipDryRunOnce), WAIT);
  await moveTo(window, DOWN, CONFIRM_TEXT.skipDryRunOnce);
  await answerDialog(window, ENTER, CONFIRM_TEXT.skipDryRunTitle("alpha"));
  await window.shows("예약했음-21");
}
/** 등록과 창 닫기가 끝나고도 남는 시각. 넘기면 아래 "아직 안 돌았다" 단언이 알린다. */
const soon = (): Date => new Date(Date.now() + 15_000);
const FIRED = { timeout: 40_000, interval: 50 };

describe("창 화면 — 예약 결과가 가는 창 (옛 TC-GW-ROUTE-03 의 첫 예약·TC-GW-ROUTE-04)", () => {
  it("GW-ROUTE-03 결과는 예약한 프로젝트의 창에만 한 번 뜨고, 도는 동안의 글·도구는 어느 창에도 없다", async () => {
    const { app, client } = await scripted.launch();
    const one = await openWindow(app); // alpha
    await newProject(client, "beta");
    const two = await openWindow(app);
    expect([one, two].map((window) => window.client.currentSessionKey())).toEqual([keyOf("alpha"), keyOf("beta")]);
    const when = soon();
    await schedule(one, when);
    expect(logsOf(app, "cron.job.registered")).toHaveLength(1);
    expect(jobsOf(app, "alpha")).toHaveLength(1);
    expect(logsOf(app, "cron.job.start")).toEqual([]);

    scripted.queue([{ name: "read_file", input: { path: "PROJECT.md" } }]);
    scripted.replyWith("예약답-22");
    const marks = [one.writes.length, two.writes.length];
    await vi.waitFor(() => expect(logsOf(app, "cron.run.delivered")).toHaveLength(1), FIRED);
    await one.shows("예약답-22");
    await one.table();
    await two.table();

    expect(scripted.pending()).toEqual([]);
    const events = app.logs().map((entry) => entry.event);
    const at = ["cron.job.registered", "cron.job.start", "cron.run.delivered"].map((event) => events.indexOf(event));
    expect(at).toEqual([...at].sort((a, b) => a - b)); // [GW-ROUTE-03:로그]
    expect(Date.now()).toBeGreaterThanOrEqual(when.getTime());
    expect(logsOf(app, "cron.run.delivered")).toHaveLength(1);
    expect(logsOf(app, "cron.run.delivery_skipped")).toEqual([]);
    await vi.waitFor(() => expect(jobsOf(app, "alpha")).toEqual([]), WAIT);

    const header = "⏰ [alpha] 첫줄 알림";
    expect(count(one.all(), header)).toBe(1); // [GW-ROUTE-03:창]
    expect(count(one.all(), "예약답-22")).toBe(1);
    expect(two.all()).not.toContain("⏰");
    expect(two.all()).not.toContain("예약답-22");

    const [first, second] = [one.writes.slice(marks[0]).join(""), two.writes.slice(marks[1]).join("")];
    expect(first.indexOf("예약답-22")).toBeGreaterThan(first.indexOf(header)); // [GW-ROUTE-03:스트림]
    expect(second).not.toContain("예약답-22");
    for (const written of [first, second]) {
      expect(written).not.toContain("read_file");
      expect(written).not.toContain("PROJECT.md");
    }
  });

  it("GW-ROUTE-04 창이 없는 동안의 결과는 그 프로젝트의 다음 창에만 '놓친 결과'로 한 번 뜬다", async () => {
    const { app, client } = await scripted.launch();
    await newProject(client, "beta");
    await currentProject(client, "alpha");
    const inbox = dataLayout(app.dataDir).projectState("alpha").missedInboxFile;
    const window = await openWindow(app);
    expect(window.client.currentSessionKey()).toBe(keyOf("alpha"));
    await schedule(window, soon());
    await window.leave("alpha", client, "beta");
    expect(logsOf(app, "cron.job.start"), "발화 전에 창이 닫혔다").toEqual([]);
    scripted.replyWith("놓친답-31");
    await vi.waitFor(() => expect(logsOf(app, "gateway.oob.queued_missed")).toHaveLength(1), FIRED);
    const kept = JSON.parse(fs.readFileSync(inbox, "utf8")) as { items: Array<{ ts: number; text: string }> };
    expect(kept.items).toHaveLength(1); // [GW-ROUTE-04:닫힘]
    expect(kept.items[0]!.text).toContain("놓친답-31");

    await currentProject(client, "beta");
    const other = await openWindow(app);
    expect(other.client.currentSessionKey()).toBe(keyOf("beta"));
    await other.table();
    expect(other.all()).not.toContain("놓친"); // [GW-ROUTE-04:다른프로젝트]
    expect(fs.existsSync(inbox)).toBe(true);
    await other.leave("beta", client, "alpha");

    await currentProject(client, "alpha");
    const first = await openWindow(app);
    await first.table();
    const fired = new Date(kept.items[0]!.ts);
    const clock = `${String(fired.getHours()).padStart(2, "0")}:${String(fired.getMinutes()).padStart(2, "0")}`;
    expect(count(first.all(), "놓친 결과 1건")).toBe(1); // [GW-ROUTE-04:첫창]
    expect(first.lines().filter((line) => line.includes(`${clock} · 예약 결과] ⏰ [alpha] 첫줄 알림`))).toHaveLength(1);
    // 꺼낸 결과는 대화 기록에도 한 줄 남아 최근 대화로 다시 보인다(T-232). 여기서 세는 것은 그 아래 알림이다.
    expect(count(first.all().split("놓친 결과 1건")[1]!, "놓친답-31")).toBe(1);
    expect(fs.existsSync(inbox)).toBe(false);
    await first.leave("alpha", client, "beta");

    await currentProject(client, "alpha");
    const again = await openWindow(app);
    expect(again.client.currentSessionKey()).toBe(keyOf("alpha"));
    await again.shows("놓친답-31"); // 최근 대화의 기록 줄
    await again.table();
    expect(again.all()).not.toContain("놓친 결과"); // [GW-ROUTE-04:재열기]
  });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const projectHomeOf = (app: Booted, id = "alpha"): string => dataLayout(app.dataDir).projectHome(id);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** 승인 창이 뜨기를 기다려, 줄 번호 `row`(0 부터)를 골라 답한다. 창이 닫힐 때까지. */
async function pickInDialog(window: Window, row: number): Promise<void> {
  await vi.waitFor(() => expect(window.visible()).toContain(CONFIRM_TEXT.outsideTitle), WAIT);
  // 확인창은 뜬 직후의 Enter 를 버린다(T-1159).
  await sleep(ENTER_GUARD_MS * 2);
  for (let i = 0; i < row; i++) {
    window.press(DOWN);
    await sleep(30);
  }
  window.press(ENTER);
  await vi.waitFor(() => expect(window.visible()).not.toContain(CONFIRM_TEXT.outsideTitle), WAIT);
}

/** 승인 창의 선택지 자리 — 제품의 순서. */
const PICK = { once: 0, session: 1, persistent: 2, sessionFolder: 3 } as const;

describe("창 화면 — `!명령` (옛 TC-CHAT-44)", () => {
  it("CHAT-44 출력은 끝나기 전에 보이고 끝나면 system 메시지 하나만 남으며, Esc 는 명령의 프로세스 그룹을 끊는다", async () => {
    const { app } = await scripted.launch();
    const window = await openWindow(app);
    // 입력줄 한 줄에 드는 짧은 경로.
    const dir = fs.mkdtempSync("/tmp/s44-");
    scripted.cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const gate = path.join(dir, "gate");
    const running = cliText("ko").repl.shellRunning;

    await window.type(`!seq 1 3; while [ ! -e ${gate} ]; do sleep 0.05; done`, "do sleep 0.05; done");
    await vi.waitFor(() => {
      expect(window.visible()).toContain(running); // [CHAT-44:1 라이브]
      expect(window.visible()).toMatch(/1\s*\n\s*2\s*\n\s*3/);
    }, WAIT);
    fs.writeFileSync(gate, "");
    await vi.waitFor(() => expect(window.visible()).not.toContain(running), WAIT); // [CHAT-44:1 끝] 라이브 줄이 사라진다
    expect(count(window.all(), "\n3")).toBe(1); // system 메시지 하나
    expect(window.all()).toMatch(/1\s*\n\s*2\s*\n\s*3/);

    const pidFile = path.join(dir, "pid");
    await window.type(`!sleep 30 & echo $! > ${pidFile}; wait`, "; wait");
    await vi.waitFor(() => expect(fs.readFileSync(pidFile, "utf8")).toMatch(/\d+\n/), WAIT);
    const child = Number(fs.readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    await window.shows(running);
    window.press(ESC);
    await window.shows("[interrupted]"); // [CHAT-44:2]
    await vi.waitFor(() => expect(alive(child)).toBe(false), WAIT);
    await vi.waitFor(() => expect(window.visible()).not.toContain(running), WAIT);
    expect(scripted.requests()).toHaveLength(0); // 모델 호출 없음
  });
});

/**
 * 모델 요청 하나를 "조각 하나를 흘리고 끝나지 않는 답"으로 바꾼다. 요청이 중단되면 그 스트림은 중단 오류로 끝난다.
 * 되돌리면 대본 대역으로 돌아간다.
 */
function streamForever(part: string): { restore: () => void; aborted: () => boolean } {
  const spy = vi.mocked(globalThis.fetch);
  const inner = spy.getMockImplementation()!;
  let aborted = false;
  spy.mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.anthropic.com/v1/messages")) return inner(input, init);
    spy.mockImplementation(inner);
    const events = [
      { type: "message_start", message: { id: "msg_hang", type: "message", role: "assistant", model: "test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${part}\n` } },
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          controller.error(new DOMException("aborted", "AbortError"));
        });
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  return { restore: () => void spy.mockImplementation(inner), aborted: () => aborted };
}

/** `sessions.json` 에서 그 대화의 run 수. */
function totalRunsOf(app: Booted, sessionId: string): number | undefined {
  const file = dataLayout(app.dataDir).projectState("alpha").conversationListFile;
  const find = (value: unknown): number | undefined => {
    if (value === null || typeof value !== "object") return undefined;
    const node = value as { sessionId?: unknown; usage?: { totalRuns?: number }; totalRuns?: number };
    if (node.sessionId === sessionId) return node.usage?.totalRuns ?? node.totalRuns;
    for (const child of Object.values(value)) {
      const found = find(child);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(JSON.parse(fs.readFileSync(file, "utf8")));
}

const transcriptsDir = (app: Booted): string => dataLayout(app.dataDir).projectState("alpha").transcriptsDir;
const transcriptOf = (app: Booted, sessionId: string): string => fs.readFileSync(path.join(transcriptsDir(app), `${sessionId}.jsonl`), "utf8");
const lastSessionId = (app: Booted): string => String(logsOf(app, "agent.run.accepted").at(-1)!["sessionId"]);

describe("창 화면 — 도는 중의 `/clear` (TC-CHAT-16 에서 옮긴 줄)", () => {
  it.each(["답이 흐르는 중", "도구가 도는 중"])("CHAT-16 %s 에 `/clear` 하면 run 이 한 번 중단되고, 새 대화에 옛 요청·응답·도구 결과가 없으며 옛 대화의 run 수는 늦게 오르지 않는다", async (when) => {
    const { app } = await scripted.launch();
    const window = await openWindow(app);
    // 옛 대화에 끝난 턴 하나.
    scripted.replyWith("먼저답-60");
    await window.submit("먼저말-60");
    await window.shows("먼저답-60");
    const oldSession = lastSessionId(app);

    const started = path.join(projectHomeOf(app), "tool-started");
    let hang: ReturnType<typeof streamForever> | undefined;
    if (when === "답이 흐르는 중") {
      hang = streamForever("옛조각-61");
      scripted.cleanups.push(hang.restore);
      await window.submit("긴글-62");
      await window.shows("옛조각-61");
    } else {
      scripted.queue([{ name: "bash", input: { command: "touch tool-started; sleep 30; echo 옛결과-63" } }]);
      await window.submit("긴글-62");
      await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), WAIT);
    }

    await window.submit("/clear");
    await vi.waitFor(() => expect(logsOf(app, "gateway.sessions.run_aborted")).toHaveLength(1), WAIT);
    await vi.waitFor(() => expect(logsOf(app, "agent.run.aborted")).toHaveLength(1), WAIT);
    const runsAtClear = totalRunsOf(app, oldSession);
    expect(runsAtClear).toBeDefined();

    const before = scripted.requests().length;
    scripted.replyWith("새답-64");
    await window.submit("방금 무슨 얘기 했지?");
    await window.shows("새답-64");
    const sent = JSON.stringify(scripted.requests().slice(before).map((request) => request.messages));
    const newSession = lastSessionId(app);
    expect(newSession).not.toBe(oldSession);
    const transcript = transcriptOf(app, newSession);
    for (const gone of ["먼저말-60", "먼저답-60", "긴글-62", "옛조각-61", "옛결과-63", "tool_result"]) {
      expect(sent, gone).not.toContain(gone);
      expect(transcript, gone).not.toContain(gone);
      expect(window.all(), gone).not.toContain(gone);
    }
    expect(logsOf(app, "gateway.sessions.run_aborted")).toHaveLength(1);
    expect(totalRunsOf(app, oldSession)).toBe(runsAtClear);
    if (hang) expect(hang.aborted(), "모델 요청이 중단됐다").toBe(true);
  });
});

describe("창 화면 — 폴더 점검 안내 (TC-HARN-21 에서 옮긴 줄)", () => {
  it("HARN-21 안내는 모델 답과 따로 한 번 보이고, 같은 내용은 새 대화에서 다시 알리지 않으며, 새 파일만 다시 알린다", async () => {
    const { app } = await scripted.launch();
    const home = projectHomeOf(app);
    fs.writeFileSync(path.join(home, "memory.md.bak-test"), "");
    fs.writeFileSync(path.join(home, "todo.md"), "- [ ] 확인할 일\n");
    const old = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(home, "todo.md"), old, old);
    const window = await openWindow(app);
    const head = "🧹 프로젝트 점검";
    const lines = (): string[] => window.all().split("\n");

    scripted.replyWith("인사답-70");
    await window.submit("안녕");
    await window.shows("인사답-70");
    await window.shows(head);
    expect(count(window.all(), head)).toBe(1); // [HARN-21:1]
    expect(window.all()).toContain("memory.md.bak-test");
    expect(lines().some((line) => line.includes("todo.md") && line.includes("20"))).toBe(true);

    await window.submit("/clear");
    const headsAfterClear = count(window.all(), head);
    scripted.replyWith("할일답-71");
    await window.submit("오늘 할 일 알려줘");
    await window.shows("할일답-71");
    expect(count(window.all(), head)).toBe(headsAfterClear); // [HARN-21:2]

    fs.writeFileSync(path.join(home, "notes-2.txt"), "");
    scripted.replyWith("감사답-72");
    await window.submit("고마워");
    await window.shows("감사답-72");
    await window.shows("notes-2.txt");
    expect(count(window.all(), head)).toBe(headsAfterClear + 1); // [HARN-21:3]
    const fresh = window.all().slice(window.all().lastIndexOf("고마워"));
    expect(fresh).toContain("memory.md.bak-test, notes-2.txt");
    expect(fresh).not.toContain("todo.md");
    expect(logsOf(app, "project.context.lint")).toHaveLength(3); // [HARN-21:lint]
  });
});

/** 승인 창이 필요한 단계는 실커널이 있는 macOS 에서만 — TC 의 환경이다. */
describe.skipIf(process.platform !== "darwin")("창 화면 — 밖 경로 승인 (옛 TC-PM-09-1·TC-SBX-15)", () => {
  /**
   * Gateway 를 띄우고 창을 연다. `$TMPDIR` 를 따로 두어 `<O>`(홈 아래 빈 폴더)가 묻지 않는 임시 구역 밖에 있게 한다.
   */
  async function setup(): Promise<{ app: Booted; client: ScriptedClient; window: Window; outside: string }> {
    const zone = fs.realpathSync(fs.mkdtempSync("/tmp/sponge-zone-"));
    scripted.cleanups.push(() => fs.rmSync(zone, { recursive: true, force: true }));
    const { app, client } = await scripted.launch({}, { TMPDIR: zone });
    const outside = path.join(fs.realpathSync(process.env["HOME"]!), "pm09-out");
    fs.mkdirSync(outside);
    await currentProject(client, "alpha");
    const window = await openWindow(app, 400);
    return { app, client, window, outside };
  }

  const asks = (window: Window): number => count(window.writes.join(""), CONFIRM_TEXT.outsideTitle);
  const toolResult = (): string => JSON.stringify(scripted.requests().at(-1)!.messages.at(-1));
  /** 도구 호출 하나를 하는 턴을 걸고, 창이 뜨면 `answer` 로 답한 뒤 답까지 기다린다. */
  async function turn(window: Window, name: string, input: Record<string, unknown>, mark: string, answer?: number | "deny"): Promise<void> {
    scripted.queue([{ name, input }]);
    scripted.replyWith(mark);
    await window.submit("다음 작업 해 줘");
    if (answer === "deny") {
      await vi.waitFor(() => expect(window.visible()).toContain(CONFIRM_TEXT.outsideTitle), WAIT);
      // 창이 키를 받기 시작한 뒤에 누른다.
      await sleep(ENTER_GUARD_MS);
      window.press(ESC);
    } else if (answer !== undefined) {
      await pickInDialog(window, answer);
    }
    await window.shows(mark);
    await vi.waitFor(() => expect(window.visible()).not.toContain(CONFIRM_TEXT.outsideTitle), WAIT);
  }

  it("PM-09 PM-08 '폴더 전체'를 고르면 같은 폴더의 쓰기·bash 쓰기·삭제는 묻지 않고, `/clear` 뒤에는 다시 묻는다", async () => {
    const { app, window, outside } = await setup();
    const at = (name: string): string => path.join(outside, name);
    const count_ = (): number => logsOf(app, "path_boundary.ask").length;

    scripted.queue([{ name: "write_file", input: { path: at("w1.txt"), content: "a" } }]);
    scripted.replyWith("답-1");
    await window.submit("w1 써 줘");
    await vi.waitFor(() => expect(window.visible()).toContain(CONFIRM_TEXT.outsideTitle), WAIT);
    const shown = window.visible();
    const labels = [
      CONFIRM_TEXT.scope.once,
      CONFIRM_TEXT.scope.session,
      CONFIRM_TEXT.scope.persistent,
      CONFIRM_TEXT.scope["session-folder"],
      CONFIRM_TEXT.scope["persistent-folder"],
      CONFIRM_TEXT.deny,
    ];
    const rows = labels.map((label) => shown.split("\n").findIndex((line) => line.replace(/^[\s│▶]+/, "").replace(/[\s│]+$/, "") === label));
    expect(rows).not.toContain(-1); // [PM-09-1:①] 선택지 6개
    expect(rows).toEqual(rows.map((_, i) => rows[0]! + i));
    expect(shown).toContain(CONFIRM_TEXT.folderLine(outside));
    await pickInDialog(window, PICK.sessionFolder);
    await window.shows("답-1");
    expect(fs.readFileSync(at("w1.txt"), "utf8")).toBe("a");
    expect(count_()).toBe(1);

    await turn(window, "write_file", { path: at("w2.txt"), content: "b" }, "답-2");
    expect(fs.readFileSync(at("w2.txt"), "utf8")).toBe("b"); // [PM-09-1:②]
    await turn(window, "bash", { command: `echo c > ${at("w3.txt")}` }, "답-3");
    expect(fs.readFileSync(at("w3.txt"), "utf8")).toBe("c\n"); // [PM-09-1:③]
    await turn(window, "bash", { command: `rm ${at("w3.txt")}` }, "답-4");
    expect(fs.existsSync(at("w3.txt"))).toBe(false); // [PM-09-1:④]
    expect(count_()).toBe(1); // ②③④ 승인 창 0회

    await window.submit("/grants");
    const listed = (): string[] => window.all().split("\n").filter((line) => /^\s*\d+[.)]?\s*\[/.test(line));
    await vi.waitFor(() => expect(window.all()).toContain("[세션·쓰기]"), WAIT); // [PM-09-1:⑤]
    expect(listed()).toHaveLength(1);
    expect(listed()[0]).toContain(outside);

    await window.submit("/clear");
    await turn(window, "write_file", { path: at("w2.txt"), content: "again" }, "답-5", "deny");
    expect(count_()).toBe(2); // [PM-09-1:⑤] 다시 묻는다
    expect(fs.readFileSync(at("w2.txt"), "utf8")).toBe("b");
    expect(asks(window)).toBeGreaterThanOrEqual(2);
  });

  it("PM-09 파일만 허용하면 그 파일의 bash 쓰기만 커널까지 열리고, 형제 파일은 다시 묻는다", async () => {
    const { app, window, outside } = await setup();
    const at = (name: string): string => path.join(outside, name);
    const count_ = (): number => logsOf(app, "path_boundary.ask").length;

    // 승인 전에 살아 있는 셸이 있어야 경계가 바뀔 때 재시작 안내가 나온다.
    await turn(window, "bash", { command: "true" }, "답-0");
    await turn(window, "write_file", { path: at("w1.txt"), content: "a\n" }, "답-1", PICK.session);
    expect(count_()).toBe(1);

    await turn(window, "bash", { command: `echo more >> ${at("w1.txt")}` }, "답-2");
    expect(count_()).toBe(1); // [PM-09-1:⑥] 같은 파일은 창 0회
    expect(toolResult()).toContain("[shell restarted — the access boundary changed");
    expect(toolResult()).not.toContain("Operation not permitted");
    expect(fs.readFileSync(at("w1.txt"), "utf8")).toBe("a\nmore\n");

    await turn(window, "bash", { command: `echo y > ${at("y.txt")}` }, "답-3", "deny");
    expect(count_()).toBe(2); // 형제 파일은 다시 묻는다
    expect(fs.existsSync(at("y.txt"))).toBe(false);
    await turn(window, "write_file", { path: at("w2.txt"), content: "b" }, "답-4", "deny");
    expect(count_()).toBe(3);
    expect(fs.existsSync(at("w2.txt"))).toBe(false);
  });

  it("PM-08 영구 승인은 Gateway 재시작 뒤에도 묻지 않고, `/grants revoke` 로 풀면 다시 묻는다", async () => {
    const { app, window, outside } = await setup();
    fs.writeFileSync(path.join(outside, "canary-95.txt"), "x");
    const ls = { command: `ls ${outside}` };

    await turn(window, "bash", ls, "답-1", PICK.persistent);
    const manifest = dataLayout(app.dataDir).projectState("alpha").manifestFile;
    const grants = (): Array<Record<string, unknown>> => (JSON.parse(fs.readFileSync(manifest, "utf8")) as { grants?: Array<Record<string, unknown>> }).grants ?? [];
    expect(grants()).toHaveLength(1);
    expect(Object.keys(grants()[0]!).sort()).toEqual(["grantedAt", "mode", "path", "via"]);
    expect(grants()[0]!["path"]).toBe(outside);
    window.client.close();

    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    const second = await startGateway({ exit: () => undefined, stderr: () => undefined });
    scripted.cleanups.push(async () => {
      await second.shutdown({ reason: "signal", signal: "SIGTERM" });
      await second.dispose();
    });
    const reopened = await openWindow(app, 400);

    await turn(reopened, "bash", ls, "답-2");
    expect(toolResult()).toContain("canary-95.txt");
    expect(asks(reopened)).toBe(0); // 재시작 뒤 창 0회
    await reopened.submit("/grants");
    await vi.waitFor(() => expect(reopened.all()).toContain(`[영구·읽기] ${outside}`), WAIT);
    await reopened.submit("/grants revoke 1");
    await vi.waitFor(() => expect(grants()).toEqual([]), WAIT);
    await turn(reopened, "bash", ls, "답-3", "deny");
    expect(asks(reopened)).toBeGreaterThan(0); // 해제 뒤 다시 묻는다
  });
});
