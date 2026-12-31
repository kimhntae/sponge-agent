/**
 * T-2410 — 사용자의 PDF 가 claudecode 에 문서 조각으로 가고, CLI 가 거절을 알리면 PDF 를 뺀 턴을 새 세션에서 한 번 더 돈다.
 * 거절 줄의 모양은 2026-12-28 실측(claude 2.1.358)이다. 가짜 CLI 는 띄울 때 세션 기록을 실제 폴더에 만든다.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { unseenPdfNote } from "../../../../src/core/sessions/turn-input.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { assistantTextLine, failedResultLine, successResultLine, syntheticErrorLine } from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";

/** `hold` 면 줄을 낸 뒤에도 끝나지 않는다 — 죽여야 끝난다. */
type Turn = { lines: string[]; exit?: number; hold?: true };
type Proc = { args: string[]; writes: string[]; ended: boolean; closed: boolean; id: string };

const DATA = Buffer.from("%PDF-1.7 비밀-본문-".repeat(9)).toString("base64");
const PDF = { data: DATA, size: Buffer.byteLength(DATA, "base64") };
const STAND_IN = `[application/pdf file, ${PDF.size} bytes]`;
const NOTE = unseenPdfNote("refused-this-time");

/** CLI 가 스스로 쓴 오류 줄. `over` 는 줄의 칸이다. */
const cliError = (over: Record<string, unknown>, text = "API Error: a document in the conversation could not be processed and was removed.") =>
  JSON.stringify({ ...(JSON.parse(syntheticErrorLine(text)) as Record<string, unknown>), ...over });
const REMOVED = cliError({ error: "invalid_request", api_error: "media_removed" });
const ok = (answer = "done"): Turn => ({ lines: [claudeInitLine(), assistantTextLine(answer), successResultLine(answer)] });
/** CLI 가 PDF 를 빼고 스스로 이어 간 답까지 낸다. */
const removedThenAnswered: Turn = { lines: [claudeInitLine(), REMOVED, assistantTextLine("지어낸 답"), successResultLine("지어낸 답")] };
const tooLong = (text = "Prompt is too long"): Turn => ({
  lines: [claudeInitLine(), cliError({ error: "invalid_request", api_error: undefined, api_error_status: 400 }, text), failedResultLine({ api_error_status: 400, result: text })],
  exit: 1,
});

let projects: string;
let turns: Turn[] = [];
let procs: Proc[] = [];

beforeEach(() => {
  projects = fs.mkdtempSync(path.join(os.tmpdir(), "t2410-"));
  fs.mkdirSync(path.join(projects, "-proj"));
  turns = [];
  procs = [];
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockImplementation(((_cmd: string, args: string[]) => {
    const after = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
    const proc: Proc = { args, writes: [], ended: false, closed: false, id: after("--session-id") ?? after("--resume") ?? "none" };
    procs.push(proc);
    fs.writeFileSync(recordOf(proc.id), "{}\n");
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const close = (code: number | null) => {
      if (proc.closed) return;
      proc.closed = true;
      child.emit("close", code);
    };
    const stdin = Object.assign(new EventEmitter(), {
      write: (text: string) => {
        proc.writes.push(text);
        const turn = turns.shift() ?? ok();
        setImmediate(() => {
          for (const line of turn.lines) if (!proc.closed) stdout.emit("data", Buffer.from(`${line}\n`, "utf8"));
          if (turn.exit !== undefined) close(turn.exit);
          else if (proc.ended && !turn.hold) close(0);
        });
        return true;
      },
      end: () => {
        proc.ended = true;
      },
    });
    const kill = () => {
      setImmediate(() => close(null));
      return true;
    };
    return Object.assign(child, { stdout, stderr: new EventEmitter(), stdin, pid: 7, kill });
  }) as never);
});
afterEach(() => fs.rmSync(projects, { recursive: true, force: true }));

const recordOf = (id: string) => path.join(projects, "-proj", `${id}.jsonl`);
const contentOf = (proc: Proc | undefined, n = 0): unknown => (JSON.parse(proc!.writes[n]!) as { message: { content: unknown } }).message.content;

const SEATS = ["살려 두는 좌석", "한 번 쓰는 좌석"] as const;
function setup(seat: (typeof SEATS)[number] = "살려 두는 좌석") {
  const logger = new InMemoryStructuredLogger();
  const ex = new ClaudeCodeAttemptExecutor({
    childFilesDir: CHILD_FILES_DIR,
    mcp: stubMcp(),
    locale: "ko",
    logger,
    cliProjectsDir: projects,
    ...(seat === "살려 두는 좌석" ? { warmIdleMs: 60_000 } : {}),
  });
  const unseen = vi.fn();
  const sent: SentPrompt[] = [];
  const chunks: string[] = [];
  const run = async (over: Partial<AttemptInput> = {}) =>
    ex.execute({
      runId: "r", sessionId: "sess-1", attempt: 1, provider: "claudecode", model: "cc-haiku", history: [], turn: "요약해줘",
      sessionKey: normalizeStoreSessionKey("project:main:test"),
      abortSignal: new AbortController().signal,
      workingDir: "/proj",
      systemContext: { stable: "SYSTEM", variable: "" },
      onPdfUnseen: unseen,
      onPromptSent: (p) => void sent.push(p),
      onChunk: (text) => void chunks.push(text),
      ...over,
    });
  const logs = (event: string) => logger.snapshot().filter((r) => r.event === event);
  return { run, unseen, sent, chunks, logs, logger };
}

describe.each(SEATS)("claudecode — 사용자의 PDF, %s (T-2410)", (seat) => {
  it("C1·C2·C7 문서 조각이 글 앞에 가고, 답한 뒤 그 세션의 기록이 지워진다", async () => {
    const t = setup(seat);
    expect((await t.run({ pdf: PDF })).assistantText).toBe("done");
    expect(procs).toHaveLength(1);
    expect(contentOf(procs[0])).toEqual([
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: DATA } },
      { type: "text", text: "Human: 요약해줘" },
    ]);
    expect(procs[0]!.args.join(" ")).not.toContain(DATA.slice(0, 40));
    expect(procs[0]!.args[procs[0]!.args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(t.unseen).not.toHaveBeenCalled();
    expect(fs.existsSync(recordOf(procs[0]!.id))).toBe(false);

    await t.run({ history: [{ role: "user", content: "요약해줘" }, { role: "assistant", content: "done" }], turn: "이어서" });
    expect(procs[1]!.args).not.toContain("--resume");
  });

  it.each([
    ["C3·C8·C9 빼고 이어 갔다는 줄", removedThenAnswered],
    ["C4 컨텍스트 초과로 끝남", tooLong()],
    ["C4 문구가 달라도", tooLong("전혀 다른 말")],
  ])("%s 이면 PDF 를 뺀 턴을 새 세션에서 한 번 더 돈다", async (_name, refused) => {
    const t = setup(seat);
    turns.push(refused, ok("못 읽었습니다"));
    expect((await t.run({ pdf: PDF })).assistantText).toBe("못 읽었습니다");
    expect(t.chunks.join("")).toBe("못 읽었습니다");
    expect(procs).toHaveLength(2);
    expect(procs[1]!.writes.join("")).not.toContain(DATA.slice(0, 40));
    expect(procs[1]!.writes[0]).toContain(JSON.stringify(NOTE).slice(1, -1).slice(0, 60));
    expect(t.unseen.mock.calls).toEqual([["refused-this-time"]]);
    expect(t.logs("provider.pdf_refused")).toMatchObject([{ level: "warn", provider: "claudecode", model: "haiku" }]);
    // C8: 첫 세션은 지워지고 둘째는 이어받지 않는다.
    expect(procs[1]!.args).not.toContain("--resume");
    expect(procs[1]!.id).not.toBe(procs[0]!.id);
    expect(fs.existsSync(recordOf(procs[0]!.id))).toBe(false);
    // C9
    expect(t.sent).toHaveLength(1);
    expect(JSON.stringify(t.sent).split(STAND_IN)).toHaveLength(2);
    expect(JSON.stringify([t.sent, t.logger.snapshot()])).not.toContain(DATA.slice(0, 40));
  });

  it.each(["authentication_failed", "rate_limit", "server_error"])("C5 %s 줄은 PDF 탓이 아니다", async (error) => {
    const t = setup(seat);
    turns.push({ lines: [claudeInitLine(), cliError({ error }), failedResultLine()], exit: 1 });
    await expect(t.run({ pdf: PDF })).rejects.toThrow();
    expect(procs).toHaveLength(1);
    expect(t.unseen).not.toHaveBeenCalled();
    // C7: 실패한 턴의 기록도 지워진다.
    expect(fs.existsSync(recordOf(procs[0]!.id))).toBe(false);
  });

  it("C5 모델이 글을 쓴 뒤의 거절은 PDF 탓이 아니다", async () => {
    const t = setup(seat);
    turns.push({ lines: [claudeInitLine(), assistantTextLine("읽어 보니"), REMOVED, successResultLine("읽어 보니")] });
    expect((await t.run({ pdf: PDF })).assistantText).toBe("읽어 보니");
    expect(procs).toHaveLength(1);
    expect(t.unseen).not.toHaveBeenCalled();
  });

  it("C6 PDF 없는 턴과 사진만 있는 턴은 지금과 같다", async () => {
    for (const over of [{}, { pictures: [{ mimeType: "image/png" as const, data: "QQ==", ref: { id: "p" } }] }]) {
      procs = [];
      const t = setup(seat);
      turns.push(removedThenAnswered);
      expect((await t.run(over)).assistantText).toBe("지어낸 답");
      expect(procs).toHaveLength(1);
      expect(t.logs("provider.pdf_refused")).toEqual([]);
    }
  });

  it("C7 중단된 턴의 기록도 지워진다", async () => {
    const t = setup(seat);
    const ac = new AbortController();
    turns.push({ lines: [claudeInitLine()], hold: true });
    const settled = t.run({ pdf: PDF, abortSignal: ac.signal }).then(() => undefined, (e: unknown) => e as Error);
    await vi.waitFor(() => expect(procs[0]?.writes).toHaveLength(1), { interval: 1 });
    ac.abort();
    expect((await settled)?.name).toBe("AbortError");
    await vi.waitFor(() => expect(fs.existsSync(recordOf(procs[0]!.id))).toBe(false), { interval: 1 });
    expect(t.unseen).not.toHaveBeenCalled();
    expect(procs).toHaveLength(1);
  });

  it("C10 거절 뒤 중단되면 다시 띄우지 않고, 둘째도 거절되면 거기서 끝난다", async () => {
    const stopped = setup(seat);
    const ac = new AbortController();
    turns.push(removedThenAnswered);
    // 거절을 읽은 뒤, 정리가 끝나기 전에 멈춘다.
    const running = stopped.run({ pdf: PDF, abortSignal: ac.signal });
    const settled = running.then(() => undefined, (e: unknown) => e as Error);
    await vi.waitFor(() => expect(stopped.logs("claudecode.stream.cli_error")).toHaveLength(1), { interval: 1 });
    ac.abort();
    expect((await settled)?.name).toBe("AbortError");
    expect(procs).toHaveLength(1);

    procs = [];
    const twice = setup(seat);
    turns.push(tooLong(), tooLong());
    await expect(twice.run({ pdf: PDF })).rejects.toThrow();
    expect(procs).toHaveLength(2);
  });
});
