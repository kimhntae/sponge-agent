/**
 * T-1573 — `sponge chat` 창의 배선을 **실제 조립**으로 본다: 실제 Gateway(`scripted-gateway` — 모델만 대역) 에 실제
 * `WsReplClient` 를 진입점과 같은 순서로 붙이고(`connect` → 첫 `session.init`), 창의 조립은 진입점이 쓰는 그
 * `assembleCliRepl`·`createWindowKey` 다. 렌더러만 호출을 순서대로 기록하는 대역이다 — 그래서 창 전체의 Ink 프레임
 * (다시 그리기에 줄이 지워지는지)은 여기서 보지 않는다(TC-CHAT-32·36·46 에 남는다). 조립이 렌더러에 넘긴 값을 실제 Ink
 * 컴포넌트로 그린 프레임은 맨 아래 절이 본다(T-1684 — 이 풀에서 ink 를 불러오는 우회는 `vitest.e2e.config.ts` 머리 주석).
 *
 * 예전에는 이 배선을 사람이 tmux 창 둘로 봤다(TC-SLASH-09·TC-CHAT-45 — 이 파일로 옮기고 폐기).
 */
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { SkillPicker } from "../../src/adapters/channels/cli/components/SkillPicker.js";
import { assembleCliRepl, createWindowKey, type CliRendererHandlers } from "../../src/entrypoints/cli/repl-assembly.js";
import { WsReplClient } from "../../src/adapters/channels/cli/ws-repl-client.js";
import type { SelectedCliRenderer } from "../../src/adapters/channels/cli/ink-renderer.js";
import type { ProjectPrompt } from "../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../src/adapters/channels/cli/cli-text.js";
import { ownerCommandText } from "../../src/core/commands/owner-command-text.js";
import { parseProjectListEntries } from "../../src/contracts/gateway/payloads.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";
import { startGateway } from "../../src/entrypoints/gateway/start.js";
import { failureOf, type Booted } from "../helpers/gateway-boot.js";
import { useScriptedGateway, type ScriptedClient } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();
const TEXT = ownerCommandText("ko").project;
const keyOf = (projectId: string): string => storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });

type Call = { method: string; args: unknown[] };

/** A renderer stand-in with every optional method: each call is kept, in order. */
function recordingRenderer(): { renderer: SelectedCliRenderer; calls: Call[] } {
  const calls: Call[] = [];
  const renderer = new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== "string" || prop === "then") return undefined;
      return (...args: unknown[]) => void calls.push({ method: prop, args });
    },
  });
  return { renderer: renderer as SelectedCliRenderer, calls };
}

/** One `sponge chat` window: the entrypoint's order — assemble, connect, then the first `session.init` (with recent turns). */
async function openWindow(app: Booted) {
  const client = new WsReplClient({ locale: "ko", windowKey: createWindowKey() });
  const { renderer, calls } = recordingRenderer();
  let handlers: CliRendererHandlers | undefined;
  const exit = vi.fn();
  const repl = assembleCliRepl({
    client,
    createRenderer: (given) => {
      handlers = given;
      return renderer;
    },
    locale: "ko",
    logger: new InMemoryStructuredLogger(),
    cwd: () => "/tmp",
    homeDir: "/nonexistent-home",
    platform: process.platform,
    columns: () => 120,
    exit,
  });
  await client.connect({ url: `ws://127.0.0.1:${String(app.port)}`, callbacks: repl.callbacks });
  scripted.cleanups.push(() => client.close());
  repl.applySessionInit(await client.sessionInit("/tmp", undefined, { wantsRecent: true }));
  const lines = (): string[] =>
    calls.filter((call) => call.method === "showSystemMessage").map((call) => String(call.args[0]));
  const prompts = (): ProjectPrompt[] =>
    calls.filter((call) => call.method === "showProjectPrompt").map((call) => call.args[0] as ProjectPrompt);
  const bypass = (): boolean | undefined =>
    calls.filter((call) => call.method === "setBypass").at(-1)?.args[0] as boolean | undefined;
  return { client, repl, handlers: handlers!, calls, lines, prompts, bypass, exit };
}

type Window = Awaited<ReturnType<typeof openWindow>>;

/** Index of the first call after `from` that matches. */
function indexOf(window: Window, from: number, match: (call: Call) => boolean): number {
  const at = window.calls.slice(from).findIndex(match);
  return at === -1 ? -1 : from + at;
}

async function newProject(client: ScriptedClient, name: string): Promise<void> {
  expect(failureOf(await client.request("project.new", { name }))).toBeUndefined();
}

/** Whether the Gateway would delete `name` for this client: false while a connected window has it open. */
async function deletable(client: ScriptedClient, name: string): Promise<boolean | undefined> {
  const response = await client.request("project.list", {});
  expect(failureOf(response)).toBeUndefined();
  const rows = parseProjectListEntries((response as { payload: Record<string, unknown> }).payload["entries"]);
  return rows?.find((row) => row.name === name)?.deletable;
}

/** The `/project` picker rows' `●`: the project this window is in. */
async function currentMark(window: Window): Promise<string[]> {
  const before = window.prompts().length;
  window.handlers.onProjectCommand?.("");
  await vi.waitFor(() => expect(window.prompts().length).toBe(before + 1));
  const prompt = window.prompts().at(-1)!;
  if (prompt.kind !== "pick") throw new Error("고르기 창이 아니다");
  return prompt.entries.filter((entry) => entry.description?.includes("●")).map((entry) => entry.name);
}

/** The `/project list` table's `●` row, as the names of `known` that row holds. */
async function tableMark(window: Window, known: readonly string[]): Promise<string[]> {
  const before = window.lines().length;
  window.handlers.onProjectCommand?.("list");
  await vi.waitFor(() => expect(window.lines().length).toBe(before + 1));
  const marked = window.lines().at(-1)!.split("\n").filter((line) => line.trimStart().startsWith("●"));
  expect(marked).toHaveLength(1);
  return known.filter((name) => new RegExp(`\\b${name}\\b`).test(marked[0]!));
}

describe("CLI 창 조립 — 창마다 프로젝트 (T-422, 옛 TC-SLASH-09)", () => {
  it("T-422 창마다 ● 가 다르고, 다른 창이 연 프로젝트는 고르기에 없고 직접 지워도 거부되며, 창을 닫으면 지워진다", async () => {
    const { app, client: shell } = await scripted.launch();
    const one = await openWindow(app); // alpha — the only project yet
    await newProject(shell, "gamma");
    await newProject(shell, "free");
    const two = await openWindow(app);
    two.handlers.onProjectCommand?.("use gamma");
    await vi.waitFor(() => expect(two.client.currentSessionKey()).toBe(keyOf("gamma")));

    // 1 — ● per window, in the `/project list` table and in the picker.
    const names = ["alpha", "gamma", "free"] as const;
    expect(await tableMark(one, names)).toEqual(["alpha"]);
    expect(await tableMark(two, names)).toEqual(["gamma"]);
    expect(await currentMark(one)).toEqual(["alpha"]);
    expect(await currentMark(two)).toEqual(["gamma"]);

    // 2 — window 2's delete picker leaves out both open projects and says why only for the other window's one.
    const linesBefore = two.lines().length;
    const promptsBefore = two.prompts().length;
    two.handlers.onProjectCommand?.("delete");
    await vi.waitFor(() => expect(two.prompts().length).toBe(promptsBefore + 1));
    const picker = two.prompts().at(-1)!;
    expect(picker.kind === "pick" && picker.mode).toBe("delete");
    expect(picker.kind === "pick" ? picker.entries.map((entry) => entry.name) : []).toEqual(["free"]);
    expect(two.lines().slice(linesBefore)).toContain(TEXT.deleteOpenElsewhereExcluded("'alpha'"));
    expect(two.lines().slice(linesBefore).some((line) => line.includes("'gamma'") && line.includes("다른 CLI 창"))).toBe(false);

    const refusedAt = two.lines().length;
    two.handlers.onProjectCommand?.("delete alpha");
    await vi.waitFor(() => expect(two.lines().length).toBeGreaterThan(refusedAt));
    expect(two.lines().slice(refusedAt).join("\n")).toContain(TEXT.reasons.openElsewhere("alpha"));
    expect(two.prompts().slice(promptsBefore + 1).some((prompt) => prompt.kind === "confirm")).toBe(false);
    expect(existsSync(dataLayout(app.dataDir).projectHome("alpha"))).toBe(true);

    // 3 — a keyless `project.new` (the `sponge project new` path) leaves the open windows where they are.
    await newProject(shell, "zeta");
    expect(await tableMark(one, [...names, "zeta"])).toEqual(["alpha"]);
    const againAt = two.lines().length;
    two.handlers.onProjectCommand?.("delete alpha");
    await vi.waitFor(() => expect(two.lines().length).toBeGreaterThan(againAt));
    expect(two.lines().slice(againAt).join("\n")).toContain(TEXT.reasons.openElsewhere("alpha"));

    // 4 — window 1 exits (`/exit`): the delete asks yes/no and, on yes, moves alpha to the archive.
    // The delete is sent once, and only after the Gateway knows the window is gone: a window that closes
    // between the CLI's `project.list` and its `project.delete` gets alpha deleted without the question.
    expect(await deletable(shell, "alpha")).toBe(false);
    one.handlers.onExit();
    expect(one.exit).toHaveBeenCalledWith(0);
    const deadline = Date.now() + 5_000;
    await vi.waitFor(async () => expect(await deletable(shell, "alpha")).toBe(true), { timeout: 5_000, interval: 50 });
    const asked = two.prompts().length;
    two.handlers.onProjectCommand?.("delete alpha");
    await vi.waitFor(() => expect(two.prompts().length).toBeGreaterThan(asked), { timeout: deadline - Date.now(), interval: 50 });
    expect(two.prompts().at(-1)).toMatchObject({ kind: "confirm", name: "alpha" });
    two.handlers.onProjectDeleteAnswer?.("alpha", true);
    await vi.waitFor(() => expect(two.lines().some((line) => line.includes("'alpha'") && line.includes("보관 폴더"))).toBe(true));
    expect(existsSync(dataLayout(app.dataDir).projectHome("alpha"))).toBe(false);
  });
});

describe("CLI 창 조립 — 확인한 요청만 프로젝트를 지운다 (T-2058)", () => {
  it("T-2058 R-1 목록을 읽은 뒤 요청이 닿기 전에 다른 창이 닫혀도 확인 없이 지워지지 않고, 다시 치면 확인을 거쳐 지워진다", async () => {
    const { app, client: shell } = await scripted.launch();
    const one = await openWindow(app); // alpha
    await newProject(shell, "gamma");
    const two = await openWindow(app); // gamma
    const alphaHome = dataLayout(app.dataDir).projectHome("alpha");

    // Window 2's own `project.list` answer is held back until window 1 is gone and the Gateway knows it.
    const request = two.client.projectRequest.bind(two.client);
    let between = 0;
    const held = vi.spyOn(two.client, "projectRequest").mockImplementation(async (method, params) => {
      const payload = await request(method, params);
      if (method === "project.list" && between === 0) {
        between += 1;
        expect(parseProjectListEntries(payload["entries"])?.find((row) => row.name === "alpha")?.deletable).toBe(false);
        one.handlers.onExit();
        await vi.waitFor(async () => expect(await deletable(shell, "alpha")).toBe(true), { timeout: 5_000 });
      }
      return payload;
    });
    const linesAt = two.lines().length;
    two.handlers.onProjectCommand?.("delete alpha");
    await vi.waitFor(() => expect(two.lines().length).toBeGreaterThan(linesAt), { timeout: 8_000 });
    expect(between).toBe(1);
    expect(existsSync(alphaHome)).toBe(true);
    expect(await deletable(shell, "alpha")).toBe(true);
    expect(two.prompts().some((prompt) => prompt.kind === "confirm")).toBe(false);
    expect(two.lines().slice(linesAt)).toEqual([TEXT.failed(TEXT.reasons.unconfirmed("alpha"), "")]);

    // Typed again, the row is deletable now: the usual yes/no, and yes deletes.
    two.handlers.onProjectCommand?.("delete alpha");
    await vi.waitFor(() => expect(two.prompts().at(-1)).toMatchObject({ kind: "confirm", name: "alpha" }));
    two.handlers.onProjectDeleteAnswer?.("alpha", true);
    await vi.waitFor(() => expect(existsSync(alphaHome)).toBe(false));
    held.mockRestore();
  });

  it("T-2058 A-2 확인 창이 뜬 사이 다른 창이 그 프로젝트를 열면 [예] 여도 다른 창 이유로 거절된다", async () => {
    const { app, client: shell } = await scripted.launch();
    await newProject(shell, "gamma");
    const asking = await openWindow(app); // gamma
    asking.handlers.onProjectCommand?.("delete alpha");
    await vi.waitFor(() => expect(asking.prompts().at(-1)).toMatchObject({ kind: "confirm", name: "alpha" }));

    const other = await openWindow(app);
    other.handlers.onProjectCommand?.("use alpha");
    await vi.waitFor(() => expect(other.client.currentSessionKey()).toBe(keyOf("alpha")));
    await vi.waitFor(async () => expect(await deletable(shell, "alpha")).toBe(false));

    const linesAt = asking.lines().length;
    asking.handlers.onProjectDeleteAnswer?.("alpha", true);
    await vi.waitFor(() => expect(asking.lines().length).toBeGreaterThan(linesAt));
    expect(asking.lines().slice(linesAt)).toEqual([TEXT.failed(TEXT.reasons.openElsewhere("alpha"), "")]);
    expect(existsSync(dataLayout(app.dataDir).projectHome("alpha"))).toBe(true);
    expect(await deletable(shell, "alpha")).toBe(false);
  });
});

describe("CLI 창 조립 — 전환 뒤 화면 (TC-CHAT-32·36·46 의 배선)", () => {
  it("CHAT-32 /project use — 다른 프로젝트는 그 최근 턴으로 다시 그린 뒤 안내, 빈 프로젝트는 비운 뒤 안내, 같은 이름·없는 이름은 다시 그리지 않는다", async () => {
    const { app, client: shell } = await scripted.launch();
    await newProject(shell, "beta");
    await scripted.run(shell, keyOf("beta"));
    await newProject(shell, "empty");
    expect(failureOf(await shell.request("project.use", { name: "alpha" }))).toBeUndefined();
    const window = await openWindow(app);
    expect(window.client.currentSessionKey()).toBe(keyOf("alpha"));
    const redraws = (from: number) =>
      window.calls.slice(from).filter((call) => call.method === "restoreSession" || call.method === "clearSession");

    // 1 — beta: its recent turns, then the switch line below them.
    let from = window.calls.length;
    window.handlers.onProjectCommand?.("use beta");
    await vi.waitFor(() => expect(window.lines().some((line) => line.includes("'beta'"))).toBe(true));
    const restored = indexOf(window, from, (call) => call.method === "restoreSession");
    expect(restored).toBeGreaterThan(-1);
    expect(window.calls[restored]!.args[1]).toBe("switch");
    expect((window.calls[restored]!.args[0] as unknown[]).length).toBeGreaterThan(0);
    expect(indexOf(window, restored, (call) => call.method === "showSystemMessage" && String(call.args[0]).includes("'beta'"))).toBeGreaterThan(restored);
    expect(redraws(from).filter((call) => call.method === "clearSession")).toEqual([]);

    // 2 — empty: the screen is cleared, then the line.
    from = window.calls.length;
    window.handlers.onProjectCommand?.("use empty");
    await vi.waitFor(() => expect(window.lines().some((line) => line.includes("'empty'"))).toBe(true));
    const cleared = indexOf(window, from, (call) => call.method === "clearSession");
    expect(cleared).toBeGreaterThan(-1);
    expect(window.calls[cleared]!.args[0]).toBe("switch");
    expect(indexOf(window, cleared, (call) => call.method === "showSystemMessage" && String(call.args[0]).includes("'empty'"))).toBeGreaterThan(cleared);

    // 3 — the same project again: a line, no redraw.
    from = window.calls.length;
    let linesAt = window.lines().length;
    window.handlers.onProjectCommand?.("use empty");
    await vi.waitFor(() => expect(window.lines().length).toBeGreaterThan(linesAt));
    expect(redraws(from)).toEqual([]);
    expect(window.client.currentSessionKey()).toBe(keyOf("empty"));

    // 4 — an unknown name: only the refusal, no redraw, still in empty.
    from = window.calls.length;
    linesAt = window.lines().length;
    window.handlers.onProjectCommand?.("use nope");
    await vi.waitFor(() => expect(window.lines().length).toBeGreaterThan(linesAt));
    expect(window.lines().slice(linesAt).join("\n")).toContain(TEXT.reasons.notFound("nope"));
    expect(redraws(from)).toEqual([]);
    expect(window.client.currentSessionKey()).toBe(keyOf("empty"));
  });

  it("CHAT-36 /project new — 화면을 비우고 생성 알림 → '작성 중' → 초안 답 순서이며, 다음 입력은 새 프로젝트 대화로 간다", async () => {
    const { app, client: shell } = await scripted.launch();
    await scripted.run(shell, keyOf("alpha"));
    const window = await openWindow(app);
    const from = window.calls.length;

    window.handlers.onProjectCommand?.("new p36");
    await vi.waitFor(() => expect(window.calls.slice(from).some((call) => call.method === "onRunEnd")).toBe(true), { timeout: 30_000 });
    const cleared = indexOf(window, from, (call) => call.method === "clearSession");
    const created = indexOf(window, from, (call) => call.method === "showSystemMessage" && String(call.args[0]).includes("'p36'"));
    const drafting = indexOf(window, from, (call) => call.method === "showSystemMessage" && call.args[0] === TEXT.drafting);
    const runStart = indexOf(window, from, (call) => call.method === "onRunStart");
    const runEnd = indexOf(window, from, (call) => call.method === "onRunEnd");
    expect(cleared).toBeGreaterThan(-1);
    expect(window.calls[cleared]!.args[0]).toBe("switch");
    expect(window.calls.slice(from).filter((call) => call.method === "restoreSession")).toEqual([]);
    expect([cleared < created, created < drafting, drafting < runStart, runStart < runEnd]).toEqual([true, true, true, true]);
    expect(window.calls[runEnd]!.args[1]).toBe("completed");
    expect(window.client.currentSessionKey()).toBe(keyOf("p36"));

    // 2 — the next line goes to p36's conversation, and nothing clears the draft turn.
    const next = window.calls.length;
    window.handlers.onInput("안녕");
    await vi.waitFor(() => expect(window.calls.slice(next).some((call) => call.method === "onRunEnd")).toBe(true), { timeout: 30_000 });
    expect(window.calls.slice(next).filter((call) => call.method === "clearSession" || call.method === "restoreSession")).toEqual([]);
    expect(window.client.currentSessionKey()).toBe(keyOf("p36"));
  });

  it("CHAT-46 다른 창이 같은 대화를 /clear 하면 이 창은 비우고(bypass 끔) '다른 창에서 새 대화' 안내를 낸다", async () => {
    const { app } = await scripted.launch();
    const one = await openWindow(app);
    const two = await openWindow(app);
    expect(two.client.currentSessionKey()).toBe(one.client.currentSessionKey());
    const from = one.calls.length;

    two.handlers.onResetSession?.();
    await vi.waitFor(() => expect(one.lines()).toContain(cliText("ko").repl.sessionClearedElsewhere));
    const cleared = indexOf(one, from, (call) => call.method === "clearSession");
    expect(one.calls[cleared]!.args).toEqual(["elsewhere", { bypassOn: false }]);
  });
});

describe("CLI 창 조립 — bypass 표시는 서버 값 (T-1213, 옛 TC-CHAT-45)", () => {
  it("T-1213 켬 → 전환하면 꺼짐 → 돌아오면 켜짐 → Gateway 재시작 뒤 꺼짐 → /clear 뒤 꺼짐이고 /bypass 답과 같다", async () => {
    const { app, client: shell } = await scripted.launch();
    await newProject(shell, "b");
    expect(failureOf(await shell.request("project.use", { name: "alpha" }))).toBeUndefined();
    const window = await openWindow(app);
    expect(window.client.currentSessionKey()).toBe(keyOf("alpha"));
    expect(window.bypass()).toBe(false);

    // 1
    window.handlers.onBypassCommand?.("on");
    await vi.waitFor(() => expect(window.bypass()).toBe(true));
    // 2 — b never had it on.
    window.handlers.onProjectCommand?.("use b");
    await vi.waitFor(() => expect(window.client.currentSessionKey()).toBe(keyOf("b")));
    await vi.waitFor(() => expect(window.bypass()).toBe(false));
    // 3 — alpha's server value.
    window.handlers.onProjectCommand?.("use alpha");
    await vi.waitFor(() => expect(window.client.currentSessionKey()).toBe(keyOf("alpha")));
    await vi.waitFor(() => expect(window.bypass()).toBe(true));

    // 4 — restart the gateway on the same data folder and port; the window reconnects by itself.
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    await vi.waitFor(() => expect(window.calls.some((call) => call.method === "onConnectionLost")).toBe(true));
    const second = await startGateway({ exit: () => undefined, stderr: () => undefined });
    scripted.cleanups.push(async () => {
      await second.shutdown({ reason: "signal", signal: "SIGTERM" });
      await second.dispose();
    });
    await vi.waitFor(() => expect(window.bypass()).toBe(false), { timeout: 15_000, interval: 100 });
    expect(window.client.currentSessionKey()).toBe(keyOf("alpha"));

    // 5 — on again, then `/clear`: off, and the `/bypass` answer says the same.
    window.handlers.onBypassCommand?.("on");
    await vi.waitFor(() => expect(window.bypass()).toBe(true));
    window.handlers.onResetSession?.();
    await vi.waitFor(() => expect(window.bypass()).toBe(false));
    const linesAt = window.lines().length;
    window.handlers.onBypassCommand?.("");
    await vi.waitFor(() => expect(window.lines().length).toBeGreaterThan(linesAt));
    expect(window.lines().slice(linesAt).join("\n")).toContain("bypass: off");
    expect(window.bypass()).toBe(false);
  });
});

describe("CLI 창 조립 — 첫 접속의 지난 대화 (T-2190)", () => {
  it("K4·K12 새 창은 지난 대화를 join 으로 한 번 받고, Gateway 재시작 뒤 다시 붙어도 또 받지 않는다", async () => {
    const { app, client: shell } = await scripted.launch();
    await scripted.run(shell, keyOf("alpha"));
    const window = await openWindow(app);
    const redraws = () => window.calls.filter((call) => call.method === "restoreSession" || call.method === "clearSession");
    expect(redraws().map((call) => [call.method, call.args[1]])).toEqual([["restoreSession", "join"]]);
    expect((redraws()[0]!.args[0] as unknown[]).length).toBeGreaterThan(0);

    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    await vi.waitFor(() => expect(window.calls.some((call) => call.method === "onConnectionLost")).toBe(true));
    const applied = window.calls.filter((call) => call.method === "setBypass").length;
    const second = await startGateway({ exit: () => undefined, stderr: () => undefined });
    scripted.cleanups.push(async () => {
      await second.shutdown({ reason: "signal", signal: "SIGTERM" });
      await second.dispose();
    });
    // The rejoin's `session.init` answer reached the screen.
    await vi.waitFor(() => expect(window.calls.filter((call) => call.method === "setBypass").length).toBeGreaterThan(applied), { timeout: 15_000, interval: 100 });
    expect(redraws()).toHaveLength(1);
  });
});

/** A terminal stand-in for Ink: stdout keeps every write, stdin is a TTY that never types. */
function fakeTerminal() {
  const writes: string[] = [];
  const stdout = Object.assign(new EventEmitter(), {
    columns: 100,
    rows: 40,
    isTTY: true,
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
  });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  return { stdout, stdin, writes };
}

/** Draws the `/project` pick prompt the way `ReplApp` does — `SkillPicker` with its entries and title — and returns the last frame. */
async function drawPicker(prompt: ProjectPrompt): Promise<string> {
  if (prompt.kind !== "pick") throw new Error("고르기 창이 아니다");
  const terminal = fakeTerminal();
  const app = render(
    React.createElement(SkillPicker, {
      skills: prompt.entries,
      title: prompt.title,
      onSelect: () => undefined,
      onCancel: () => undefined,
      text: cliText("ko").skillPicker,
      columns: terminal.stdout.columns,
      maxRows: terminal.stdout.rows,
    }),
    {
      stdout: terminal.stdout as unknown as NodeJS.WriteStream,
      stdin: terminal.stdin as unknown as NodeJS.ReadStream,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  try {
    await vi.waitFor(() => expect(terminal.writes.join("")).toContain(prompt.title));
  } finally {
    app.unmount();
    app.cleanup();
  }
  return terminal.writes.filter((chunk) => chunk.includes(prompt.title)).at(-1)!;
}

/** The frame's rows that carry this window's `●`. */
const markedRows = (frame: string): string[] => frame.split("\n").filter((row) => row.includes("●"));

describe("CLI 창 조립 — Ink 로 그린 프레임 (T-1684)", () => {
  it("T-1684 e2e 풀에서 ink 를 불러온다", async () => {
    const ink = await import("ink");
    expect(typeof ink.render).toBe("function");
  });

  it("T-1684 실제 Gateway 의 /project 피커를 Ink 로 그리면 창마다 제목·프로젝트 이름·자기 ● 가 보인다", async () => {
    const { app, client: shell } = await scripted.launch();
    const one = await openWindow(app); // alpha
    await newProject(shell, "gamma");
    const two = await openWindow(app);
    two.handlers.onProjectCommand?.("use gamma");
    await vi.waitFor(() => expect(two.client.currentSessionKey()).toBe(keyOf("gamma")));

    const pickerOf = async (window: Window): Promise<ProjectPrompt> => {
      const before = window.prompts().length;
      window.handlers.onProjectCommand?.("");
      await vi.waitFor(() => expect(window.prompts().length).toBe(before + 1));
      return window.prompts().at(-1)!;
    };

    // Two renders in one process, each unmounted: the second draws as well as the first.
    const frames = [await drawPicker(await pickerOf(one)), await drawPicker(await pickerOf(two))];
    for (const frame of frames) {
      expect(frame).toContain("alpha");
      expect(frame).toContain("gamma");
    }
    const [first, second] = frames.map(markedRows);
    expect(first).toHaveLength(1);
    expect(first![0]).toMatch(/\balpha\b/);
    expect(first![0]).not.toMatch(/\bgamma\b/);
    expect(second).toHaveLength(1);
    expect(second![0]).toMatch(/\bgamma\b/);
    expect(second![0]).not.toMatch(/\balpha\b/);
  });
});
