import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import type { TurnPicture } from "../../../../src/contracts/sessions/turn-picture.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-2232 — 소유자가 보낸 사진이 claudecode 모델에 이미지 블록으로 가고, CLI 가 두 자리에 남긴 사본이 턴 끝에 지워진다.
// 가짜 CLI 는 띄울 때 세션 기록을, 사진 줄을 받은 때 임시 사본을 실제 임시 폴더에 만든다. 판정은 파일 유무로 한다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { assistantTextLine, failedResultLine, successResultLine } from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { failFsCalls } from "../../../helpers/fs-failure.js";

const mockSpawn = vi.mocked(spawn);

/** 한 턴: 줄을 내고, `exit` 가 있으면 그 코드로 끝난다. `missing` 은 이어 갈 세션이 없는 CLI — 아무것도 남기지 않는다. */
type Turn = { lines: string[]; exit?: number; missing?: true };
type Proc = { args: string[]; env: NodeJS.ProcessEnv; writes: string[]; ended: boolean; killed: boolean; closed: boolean; id: string };

const ok = (answer = "done"): Turn => ({ lines: [claudeInitLine(), assistantTextLine(answer), successResultLine(answer)] });
const hang = (...lines: string[]): Turn => ({ lines });
const missing = (): Turn => ({
  lines: [JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0 })],
  exit: 1,
  missing: true,
});

let root: string;
let projects: string;
let temp: string;
let turns: Turn[] = [];
let procs: Proc[] = [];
/** 사본을 찾은 시점이 프로세스가 닫힌 뒤인지 보려고, 닫힐 때 남아 있던 사본 수를 적는다. */
let copiesAtClose: number[] = [];
/** 프로세스가 입력을 받은 바로 그때, 답하기 전에 부른다. */
let onWrite: ((id: string) => void) | undefined;

const argAfter = (args: readonly string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const recordOf = (id: string) => path.join(projects, "-proj", `${id}.jsonl`);
const tempOf = (id: string) => path.join(temp, "-proj", id);
const left = (id: string) => [recordOf(id), tempOf(id)].filter((p) => fs.existsSync(p));
const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
/** The executor writes its temp files before it spawns; how many ticks that takes depends on the machine. */
const untilSpawned = (n = 1) => vi.waitFor(() => expect(procs.length).toBeGreaterThanOrEqual(n), { interval: 1 });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "t2232-"));
  projects = path.join(root, "projects");
  temp = path.join(root, "claude-501");
  fs.mkdirSync(path.join(projects, "-proj"), { recursive: true });
  fs.mkdirSync(path.join(temp, "-proj"), { recursive: true });
  turns = [];
  procs = [];
  copiesAtClose = [];
  onWrite = undefined;
  mockSpawn.mockReset();
  mockSpawn.mockImplementation(((_cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    const id = argAfter(args, "--session-id") ?? argAfter(args, "--resume") ?? "none";
    const proc: Proc = { args, env: opts.env, writes: [], ended: false, killed: false, closed: false, id };
    procs.push(proc);
    if (argAfter(args, "--session-id") !== undefined) fs.writeFileSync(recordOf(id), "{}\n");
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const close = (code: number | null) => {
      if (proc.closed) return;
      proc.closed = true;
      copiesAtClose.push(id === "none" ? 0 : left(id).length);
      child.emit("close", code);
    };
    const stdin = Object.assign(new EventEmitter(), {
      write: (text: string) => {
        proc.writes.push(text);
        const turn = turns.shift() ?? ok();
        if (text.includes('"type":"image"') && id !== "none" && !turn.missing) {
          fs.mkdirSync(path.join(tempOf(id), "images"), { recursive: true });
          fs.writeFileSync(path.join(tempOf(id), "images", "1.jpg"), "copy");
        }
        onWrite?.(id);
        setImmediate(() => {
          if (proc.closed) return;
          for (const line of turn.lines) stdout.emit("data", Buffer.from(`${line}\n`, "utf8"));
          if (turn.exit !== undefined) close(turn.exit);
          else if (proc.ended && turn.lines.some((l) => l.includes('"type":"result"'))) close(0);
        });
        return true;
      },
      end: () => {
        proc.ended = true;
      },
    });
    const kill = () => {
      proc.killed = true;
      setImmediate(() => close(null));
      return true;
    };
    return Object.assign(child, { stdout, stderr: new EventEmitter(), stdin, pid: 7, kill });
  }) as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const KEY = normalizeStoreSessionKey("project:main:test");
const OTHER = normalizeStoreSessionKey("project:main:other");
const CRON = normalizeStoreSessionKey("project:main:cron:job-1");

const photo = (seed: string, mimeType: TurnPicture["mimeType"] = "image/jpeg"): TurnPicture => ({
  mimeType,
  data: Buffer.from(`${seed}-사진-바이트-`.repeat(12)).toString("base64"),
  ref: { id: seed },
});
const ONE = photo("하나");
const TWO = photo("둘", "image/png");
const piece = (p: TurnPicture) => p.data.slice(0, 40);

const historyBefore = (n: number): AttemptInput["history"] =>
  Array.from({ length: n - 1 }, (_, i) => [
    { role: "user" as const, content: `t${String(i + 1)}` },
    { role: "assistant" as const, content: `a${String(i + 1)}` },
  ]).flat();

function turnInput(n: number, over: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: `run-${String(n)}`,
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-sonnet",
    history: historyBefore(n),
    turn: `t${String(n)}`,
    sessionKey: KEY,
    abortSignal: new AbortController().signal,
    workingDir: "/proj",
    systemContext: { stable: "SYSTEM", variable: "" },
    ...over,
  };
}

type Seat = "살려 두는 좌석" | "한 번 쓰는 좌석";
const SEATS: Seat[] = ["살려 두는 좌석", "한 번 쓰는 좌석"];

function newExecutor(seat: Seat = "살려 두는 좌석", over: { cliTempDir?: string | null; cliProjectsDir?: string | null } = {}) {
  const logger = new InMemoryStructuredLogger();
  const projectsDir = over.cliProjectsDir === undefined ? projects : over.cliProjectsDir;
  const tempDir = over.cliTempDir === undefined ? temp : over.cliTempDir;
  const ex = new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: stubMcp(),
    locale: "ko",
    logger,
    ...(projectsDir !== null ? { cliProjectsDir: projectsDir } : {}),
    ...(tempDir !== null ? { cliTempDir: tempDir } : {}),
    ...(seat === "살려 두는 좌석" ? { warmIdleMs: 60_000 } : {}),
  });
  return { ex, logger };
}
const logsOf = (logger: InMemoryStructuredLogger, event: string) =>
  logger.snapshot().filter((e) => e.event === event) as unknown as Record<string, unknown>[];
const FAILED = "claudecode.session.discard_failed";
const DISCARDED = "claudecode.session.discarded";

const contentOf = (raw: string): unknown => (JSON.parse(raw) as { message: { content: unknown } }).message.content;
/** 실행마다 달라지는 값(세션 id, 임시 설정 파일 경로)을 뺀 인자. */
const stableArgs = (args: readonly string[]) =>
  args.map((a, i) => (["--session-id", "--resume", "--mcp-config"].includes(args[i - 1] ?? "") ? "*" : a));

describe("claudecode 사용자 사진 — 넘기는 모양 (T-2232)", () => {
  it("P1 살려 두는 좌석은 사용자 줄 하나에 사진들을 순서대로, 글을 마지막에 싣는다", async () => {
    const { ex } = newExecutor();
    await ex.execute(turnInput(1, { pictures: [ONE, TWO] }));
    expect(argAfter(procs[0]!.args, "--input-format")).toBe("stream-json");
    expect(procs[0]!.writes).toHaveLength(1);
    const raw = procs[0]!.writes[0]!;
    expect(raw.indexOf("\n")).toBe(raw.length - 1);
    expect(contentOf(raw)).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: ONE.data } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: TWO.data } },
      { type: "text", text: expect.stringContaining("t1") },
    ]);
  });

  it("P2 한 번 쓰는 좌석도 사진 턴에는 stream-json 한 줄을 쓰고 표준 입력을 닫는다", async () => {
    const { ex } = newExecutor("한 번 쓰는 좌석");
    await ex.execute(turnInput(1, { sessionKey: CRON, pictures: [ONE] }));
    expect(argAfter(procs[0]!.args, "--input-format")).toBe("stream-json");
    expect(procs[0]!.writes).toHaveLength(1);
    expect((contentOf(procs[0]!.writes[0]!) as { type: string }[]).map((b) => b.type)).toEqual(["image", "text"]);
    expect(procs[0]!.ended).toBe(true);
  });

  it.each(SEATS)("P3 %s 에서 사진이 없거나 빈 목록이면 인자와 입력이 그대로다", async (seat) => {
    const seen: { args: string[]; writes: string[] }[] = [];
    for (const over of [{}, { pictures: [] }]) {
      procs = [];
      await newExecutor(seat).ex.execute(turnInput(1, over));
      seen.push({ args: stableArgs(procs[0]!.args), writes: procs[0]!.writes });
    }
    expect(seen[1]).toEqual(seen[0]);
    if (seat === "살려 두는 좌석") expect(contentOf(seen[0]!.writes[0]!)).toBe("Human: t1");
    else {
      expect(seen[0]!.writes).toEqual(["Human: t1"]);
      expect(seen[0]!.args).not.toContain("--input-format");
    }
  });

  it.each(SEATS)("PM-06 P4 %s 의 사진 턴도 @경로 펼침을 끈 환경과 모든 읽기 금지로 뜬다", async (seat) => {
    vi.stubEnv("CLAUDE_CODE_DISABLE_ATTACHMENTS", "0");
    await newExecutor(seat).ex.execute(turnInput(1, { pictures: [ONE] }));
    expect(procs[0]!.env["CLAUDE_CODE_DISABLE_ATTACHMENTS"]).toBe("1");
    expect(JSON.parse(argAfter(procs[0]!.args, "--settings")!).permissions.deny).toContain("Read(//**)");
  });

  it.each(SEATS)("PM-05 P4b %s 의 사진 턴은 도구·MCP·설정 인자를 바꾸지 않는다", async (seat) => {
    await newExecutor(seat).ex.execute(turnInput(1));
    await newExecutor(seat).ex.execute(turnInput(1, { pictures: [ONE] }));
    const [without, withPicture] = procs.map((p) => stableArgs(p.args));
    const formatAt = withPicture!.indexOf("--input-format");
    const expected = seat === "살려 두는 좌석" ? withPicture! : withPicture!.filter((_, i) => i !== formatAt && i !== formatAt + 1);
    expect(formatAt).toBeGreaterThan(0);
    expect(expected).toEqual(without);
  });

  it("P7 보낸 글의 기록에는 사진마다 종류와 크기 한 줄이 글 앞에 있고 바이트는 없다", async () => {
    const sent: SentPrompt[] = [];
    await newExecutor().ex.execute(turnInput(1, { pictures: [ONE, TWO], onPromptSent: (p) => void sent.push(p) }));
    expect(sent).toHaveLength(1);
    const { prompt } = sent[0] as Extract<SentPrompt, { kind: "prompt" }>;
    const bytes = (p: TurnPicture) => String(Buffer.from(p.data, "base64").length);
    expect(prompt).toBe(`[image/jpeg picture, ${bytes(ONE)} bytes]\n[image/png picture, ${bytes(TWO)} bytes]\nHuman: t1`);
    expect(JSON.stringify(sent)).not.toContain(piece(ONE));
  });

  it("P13 도구를 끈 한 번짜리 호출은 사진을 싣지만 지울 세션이 없다", async () => {
    const { ex, logger } = newExecutor();
    turns.push({ lines: [claudeInitLine({ tools: [], mcp_servers: [] }), successResultLine("done")] });
    await ex.execute(turnInput(1, { toolsDisabled: true, pictures: [ONE] }));
    expect(procs[0]!.args).toContain("--no-session-persistence");
    expect(procs[0]!.writes[0]).toContain(ONE.data);
    expect([...logsOf(logger, DISCARDED), ...logsOf(logger, FAILED)]).toEqual([]);
  });
});

describe("claudecode 사용자 사진 — 턴이 끝난 뒤 (T-2232)", () => {
  it("P5·P6 글 → 사진 → 글: 사진 턴 뒤 프로세스와 두 자리의 사본이 없어지고 다음 턴은 글만 실은 새 세션이다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(2, { pictures: [ONE] }));
    expect(procs).toHaveLength(1);
    expect(procs[0]!.writes[1]).toContain(ONE.data);
    expect(procs[0]!.closed).toBe(true);
    expect(copiesAtClose).toEqual([2]);
    expect(left(procs[0]!.id)).toEqual([]);
    expect(logsOf(logger, DISCARDED)).toEqual([expect.objectContaining({ reason: "picture", removed: 2 })]);

    await ex.execute(turnInput(3));
    expect(procs).toHaveLength(2);
    expect(argAfter(procs[1]!.args, "--resume")).toBeUndefined();
    expect(argAfter(procs[1]!.args, "--session-id")).not.toBe(procs[0]!.id);
    expect(logsOf(logger, "claudecode.session.fresh")).toEqual([expect.objectContaining({ reason: "picture-discarded" })]);
    const third = contentOf(procs[1]!.writes[0]!);
    expect(third).toEqual(expect.stringContaining("Human: t2"));
    expect(third).not.toContain(piece(ONE));
  });

  const cases = SEATS.flatMap((seat) => (["실패", "중단"] as const).map((how) => [seat, how] as const));
  it.each(cases)("P8·P9 %s 의 사진 턴이 %s 해도 프로세스가 닫힌 뒤 두 자리를 지우고 바이트·경로를 로그에 남기지 않는다", async (seat, how) => {
    const { ex, logger } = newExecutor(seat);
    const ac = new AbortController();
    turns.push(how === "실패" ? { lines: [claudeInitLine(), failedResultLine()], exit: 1 } : hang(claudeInitLine(), assistantTextLine("도중")));
    const run = Promise.resolve(ex.execute(turnInput(1, { pictures: [ONE], abortSignal: ac.signal })));
    const caught = run.then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    await untilSpawned();
    await flush();
    if (how === "중단") ac.abort();
    const error = await caught;
    expect(error).toBeInstanceOf(Error);
    expect(error!.name === "AbortError").toBe(how === "중단");
    expect(copiesAtClose).toEqual([2]);
    expect(left(procs[0]!.id)).toEqual([]);
    const said = JSON.stringify(logger.snapshot()) + String(error);
    for (const secret of [piece(ONE), temp, projects]) expect(said).not.toContain(secret);

    await ex.execute(turnInput(2));
    expect(argAfter(procs[1]!.args, "--session-id")).toBeDefined();
  });

  it("P8 성공한 사진 턴의 로그에도 바이트와 경로가 없다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1, { pictures: [ONE] }));
    const said = JSON.stringify(logger.snapshot());
    for (const secret of [piece(ONE), temp, projects]) expect(said).not.toContain(secret);
  });

  it("P10 이어 갈 세션이 없어 실패하면 같은 사진으로 다시 보내고, 없는 세션을 지우려다 경고하지 않는다", async () => {
    const { ex, logger } = newExecutor("한 번 쓰는 좌석");
    await ex.execute(turnInput(1));
    fs.rmSync(recordOf(procs[0]!.id)); // The CLI's own record went away.
    turns.push(missing());
    const onPromptSent = vi.fn();
    const out = await ex.execute(turnInput(2, { pictures: [ONE], onPromptSent }));
    expect(out.assistantText).toBe("done");
    expect(procs).toHaveLength(3);
    expect(argAfter(procs[1]!.args, "--resume")).toBe(procs[0]!.id);
    const retried = JSON.stringify(contentOf(procs[2]!.writes[0]!));
    expect(retried).toContain(ONE.data);
    expect(retried).toContain("Human: t1");
    expect(onPromptSent).toHaveBeenCalledTimes(1);
    expect(logsOf(logger, FAILED)).toEqual([]);
    expect(logsOf(logger, DISCARDED)).toHaveLength(1);
    expect(left(procs[2]!.id)).toEqual([]);
  });

  it("P10 살려 두는 좌석의 다시 보내기도 같다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    fs.rmSync(recordOf(procs[0]!.id));
    turns.push(missing());
    // Another model: the kept process cannot take the turn, so it resumes in a new one.
    await ex.execute(turnInput(2, { model: "cc-haiku", pictures: [ONE] }));
    expect(procs).toHaveLength(3);
    expect(argAfter(procs[1]!.args, "--resume")).toBe(procs[0]!.id);
    expect(procs[2]!.writes[0]).toContain(ONE.data);
    expect(logsOf(logger, FAILED)).toEqual([]);
    expect(logsOf(logger, DISCARDED)).toHaveLength(1);
    expect(left(procs[2]!.id)).toEqual([]);
  });

  it("P11 새 세션이 init 전에 실패해도 남은 사본을 지운다", async () => {
    turns.push({ lines: [], exit: 1 });
    await expect(newExecutor().ex.execute(turnInput(1, { pictures: [ONE] }))).rejects.toThrow();
    expect(copiesAtClose).toEqual([2]);
    expect(left(procs[0]!.id)).toEqual([]);
  });

  it("P12 이어 가던 세션이 init 전에 중단되면 그 세션의 두 자리를 지운다", async () => {
    const { ex } = newExecutor("한 번 쓰는 좌석");
    await ex.execute(turnInput(1));
    turns.push(hang());
    const ac = new AbortController();
    const run = ex.execute(turnInput(2, { pictures: [ONE], abortSignal: ac.signal }));
    const rejected = expect(run).rejects.toMatchObject({ name: "AbortError" });
    await untilSpawned(2);
    await flush();
    expect(left(procs[0]!.id)).toHaveLength(2);
    ac.abort();
    await rejected;
    expect(argAfter(procs[1]!.args, "--resume")).toBe(procs[0]!.id);
    expect(left(procs[0]!.id)).toEqual([]);
  });
});

describe("claudecode CLI 사본 — 두 자리 정리 (T-2232 D7)", () => {
  it("D1 두 자리의 결과를 한 줄로 남기고 removed 는 합이다", async () => {
    const { ex, logger } = newExecutor();
    onWrite = (id) => fs.mkdirSync(path.join(projects, "-proj", id));
    await ex.execute(turnInput(1, { pictures: [ONE] }));
    expect(logsOf(logger, DISCARDED)).toEqual([expect.objectContaining({ reason: "picture", removed: 3 })]);
    expect(logsOf(logger, FAILED)).toEqual([]);
  });

  it("D2 임시 폴더만 못 지우면 세션 기록은 지우고 temp-remove-failed 로 알린다", async () => {
    const { ex, logger } = newExecutor();
    const removal = failFsCalls(fsPromises, "rm", (p) => p.startsWith(temp));
    try {
      expect((await ex.execute(turnInput(1, { pictures: [ONE] }))).assistantText).toBe("done");
    } finally {
      removal.restore();
    }
    expect(left(procs[0]!.id)).toEqual([tempOf(procs[0]!.id)]);
    const failed = logsOf(logger, FAILED);
    expect(failed).toEqual([expect.objectContaining({ cause: "picture", reason: "temp-remove-failed" })]);
    expect(JSON.stringify(failed)).not.toContain(root);
  });

  it.each([
    ["remove-failed", {}],
    ["not-found", {}],
    ["projects-dir-unknown", { cliProjectsDir: null }],
  ] as const)("D3 세션 기록 쪽이 %s 여도 임시 사본은 지운다", async (reason, over) => {
    const { ex, logger } = newExecutor("살려 두는 좌석", over);
    const removal = reason === "remove-failed" ? failFsCalls(fsPromises, "rm", (p) => p.startsWith(projects)) : undefined;
    try {
      if (reason === "not-found") onWrite = (id) => fs.rmSync(recordOf(id));
      await ex.execute(turnInput(1, { pictures: [ONE] }));
    } finally {
      removal?.restore();
    }
    expect(fs.existsSync(tempOf(procs[0]!.id))).toBe(false);
    expect(logsOf(logger, FAILED)).toEqual([expect.objectContaining({ reason })]);
  });

  it("D4 임시 폴더를 받지 않은 실행기는 그 폴더를 건드리지 않는다", async () => {
    const { ex, logger } = newExecutor("살려 두는 좌석", { cliTempDir: null });
    await ex.execute(turnInput(1, { pictures: [ONE] }));
    expect(left(procs[0]!.id)).toEqual([tempOf(procs[0]!.id)]);
    expect(logsOf(logger, DISCARDED)).toEqual([expect.objectContaining({ removed: 1 })]);
    expect(logsOf(logger, FAILED)).toEqual([]);
  });

  it("D5·D6 세션 끝과 Gateway 종료는 그 대화의 임시 폴더도 지우고, 임시 폴더가 없던 대화는 경고하지 않는다", async () => {
    const { ex, logger } = newExecutor();
    await ex.execute(turnInput(1));
    await ex.execute(turnInput(1, { sessionKey: OTHER }));
    const [mine, others] = [procs[0]!.id, procs[1]!.id];
    fs.mkdirSync(path.join(tempOf(mine), "scratch"), { recursive: true });
    fs.mkdirSync(path.join(tempOf("someone-else"), "images"), { recursive: true });
    await ex.endSession(KEY);
    expect(left(mine)).toEqual([]);
    expect(left(others)).toEqual([recordOf(others)]);
    fs.mkdirSync(tempOf(others));
    await ex.endAll();
    expect(left(others)).toEqual([]);
    expect(fs.existsSync(tempOf("someone-else"))).toBe(true);
    expect(logsOf(logger, FAILED)).toEqual([]);

    const again = newExecutor();
    await again.ex.execute(turnInput(1));
    await again.ex.endSession(KEY);
    expect(logsOf(again.logger, DISCARDED)).toEqual([expect.objectContaining({ removed: 1 })]);
    expect(logsOf(again.logger, FAILED)).toEqual([]);
  });
});
