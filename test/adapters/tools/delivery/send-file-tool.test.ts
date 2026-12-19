/**
 * T-1863 — `send_file`: what may be sent (the project folder by real path, the personal layer by trust, the size
 * limits), where it goes (a scheduled run's result, a Telegram run, the terminal's path), and what the logs keep.
 * Design §5 cases C1–C23 and P1–P5 (run 20261207_t1863-send-file).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSendFileTool, latestStepPicture, type SendFileToolOptions } from "../../../../src/adapters/tools/delivery/send-file-tool.js";
import {
  MAX_FILE_BYTES,
  MAX_PICTURE_BYTES,
  type OutgoingFile,
  type RunFileSender,
  type ScheduledResultFiles,
} from "../../../../src/contracts/channels/file-send.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const LIVE: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const signal = new AbortController().signal;

let root: string;
let project: string;
let outside: string;
let steps: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t1863-")));
  project = path.join(root, "projects", "demo");
  outside = path.join(root, "outside");
  steps = path.join(root, "state", "browser-steps");
  fs.mkdirSync(path.join(project, "memory", "logs"), { recursive: true });
  fs.mkdirSync(path.join(project, "docs"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(project, "docs", "notes.txt"), "hello");
  fs.writeFileSync(path.join(project, "memory.md"), "# memory");
  fs.writeFileSync(path.join(project, "todo.md"), "- [ ] a");
  fs.writeFileSync(path.join(project, "memory", "logs", "2026-12-06.md"), "log");
  fs.writeFileSync(path.join(outside, "secret.txt"), "no");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A file of `size` bytes without writing them (sparse). */
function sized(name: string, size: number): string {
  const file = path.join(project, name);
  fs.writeFileSync(file, "");
  fs.truncateSync(file, size);
  return file;
}

function harness(over: { trust?: SessionTrust; channel?: "telegram" | "cli"; scheduled?: boolean; runId?: string | undefined; sendResult?: { ok: true } | { ok: false; reason: string } } = {}) {
  const sent: OutgoingFile[] = [];
  const attached: OutgoingFile[] = [];
  const sender: RunFileSender = {
    sendFileForRun: vi.fn(async (_runId: string, file: OutgoingFile) => {
      sent.push(file);
      return over.sendResult ?? { ok: true as const };
    }),
  };
  const shelf: ScheduledResultFiles = { attach: vi.fn((_runId: string, file: OutgoingFile) => void attached.push(file)) };
  const logger = new InMemoryStructuredLogger();
  const options: SendFileToolOptions = {
    projectDir: project,
    workingDir: project,
    stepsDir: steps,
    getTrust: () => over.trust ?? LIVE,
    getRunId: () => ("runId" in over ? over.runId : "run-1"),
    getChannelType: () => over.channel ?? "telegram",
    live: { telegram: sender },
    scheduled: () => (over.scheduled === false ? undefined : shelf),
    logger,
  };
  const tool = createSendFileTool(options);
  const call = (input: unknown) => tool.execute(input, signal);
  const portCalls = () => (sender.sendFileForRun as ReturnType<typeof vi.fn>).mock.calls.length + (shelf.attach as ReturnType<typeof vi.fn>).mock.calls.length;
  return { call, sent, attached, sender, shelf, logger, portCalls };
}

describe("T1863 입력 — path 와 last_screenshot 중 정확히 하나", () => {
  it("T1863 C1 둘 다 없으면 실패", async () => {
    const h = harness();
    await expect(h.call({})).rejects.toThrow(/exactly one of path and last_screenshot/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C2 둘 다 있으면 실패", async () => {
    const h = harness();
    await expect(h.call({ path: "docs/notes.txt", last_screenshot: true })).rejects.toThrow(/exactly one/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C3 last_screenshot: false 만 있으면 C1 과 같은 실패", async () => {
    const h = harness();
    await expect(h.call({ last_screenshot: false })).rejects.toThrow(/exactly one/);
  });
});

describe("T1863 범위 — 프로젝트 폴더 안 일반 파일만", () => {
  it("T1863 C5 상대 경로로 프로젝트 밖", async () => {
    const h = harness();
    await expect(h.call({ path: "../../outside/secret.txt" })).rejects.toThrow(/not inside this project's folder/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C6 절대 경로로 프로젝트 밖", async () => {
    const h = harness();
    await expect(h.call({ path: path.join(outside, "secret.txt") })).rejects.toThrow(/not inside this project's folder/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C7 프로젝트 안 symlink 가 밖을 가리키면 실경로로 막는다", async () => {
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(project, "link.txt"));
    const h = harness();
    await expect(h.call({ path: "link.txt" })).rejects.toThrow(/not inside this project's folder/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C8 프로젝트 폴더를 symlink 경로로 열어도 안의 파일은 보낸다", async () => {
    const alias = path.join(root, "alias");
    fs.symlinkSync(project, alias);
    const h = harness();
    const tool = createSendFileTool({
      projectDir: alias,
      workingDir: alias,
      stepsDir: steps,
      getTrust: () => LIVE,
      getRunId: () => "run-1",
      getChannelType: () => "telegram",
      live: { telegram: h.sender },
      scheduled: () => undefined,
    });
    await expect(tool.execute({ path: "docs/notes.txt" }, signal)).resolves.toMatch(/Sent notes\.txt/);
    expect(h.sent[0]!.path).toBe(path.join(project, "docs", "notes.txt"));
  });

  it("T1863 C9 폴더·없는 경로는 실패", async () => {
    const h = harness();
    await expect(h.call({ path: "docs" })).rejects.toThrow(/not a regular file/);
    await expect(h.call({ path: "nope.txt" })).rejects.toThrow(/not a regular file/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C10 하위 폴더의 텍스트 파일은 소유자 Telegram run 으로 문서로 간다", async () => {
    const h = harness();
    const text = await h.call({ path: "docs/notes.txt", caption: "메모" });
    expect(h.sender.sendFileForRun).toHaveBeenCalledTimes(1);
    expect((h.sender.sendFileForRun as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe("run-1");
    expect(h.sent[0]).toEqual({ path: path.join(project, "docs", "notes.txt"), name: "notes.txt", kind: "document", caption: "메모" });
    expect(text).toMatch(/Sent notes\.txt to the user as a document/);
  });
});

describe("T1863 개인 기억 (PM-15·PM-25)", () => {
  it("PM-15 T1863 P1 예약 실행은 memory.md 를 보내지 못한다", async () => {
    const h = harness({ trust: CRON, channel: "cli" });
    await expect(h.call({ path: "memory.md" })).rejects.toThrow(/personal memory files/);
    expect(h.attached).toEqual([]);
  });

  it("PM-25 T1863 P2 예약 실행은 todo.md·memory/ 아래 일일 기록을 보내지 못한다", async () => {
    const h = harness({ trust: CRON, channel: "cli" });
    await expect(h.call({ path: "todo.md" })).rejects.toThrow(/personal memory files/);
    await expect(h.call({ path: "memory/logs/2026-12-06.md" })).rejects.toThrow(/personal memory files/);
    expect(h.attached).toEqual([]);
  });

  it("PM-15 T1863 P3 소유자 1:1 은 memory.md 를 보낸다", async () => {
    const h = harness();
    await h.call({ path: "memory.md" });
    expect(h.sender.sendFileForRun).toHaveBeenCalledTimes(1);
    expect(h.sent[0]!.path).toBe(path.join(project, "memory.md"));
  });

  it("PM-25 T1863 P5 예약 실행은 사용자 프로필(공용 구역 = 프로젝트 밖)을 보내지 못한다", async () => {
    const shared = path.join(root, "shared");
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, "USER.md"), "me");
    const h = harness({ trust: CRON, channel: "cli" });
    await expect(h.call({ path: path.join(shared, "USER.md") })).rejects.toThrow(/not inside this project's folder/);
    expect(h.attached).toEqual([]);
  });
});

describe("T1863 모양과 한도 — 계약 상수에서", () => {
  it("T1863 C11 10 MB 정확히인 .png 는 사진", async () => {
    sized("big.png", MAX_PICTURE_BYTES);
    const h = harness();
    await h.call({ path: "big.png" });
    expect(h.sent[0]!.kind).toBe("photo");
  });

  it("T1863 C12 10 MB + 1 바이트인 .jpg 는 문서 (실패 아님)", async () => {
    sized("big.jpg", MAX_PICTURE_BYTES + 1);
    const h = harness();
    await h.call({ path: "big.jpg" });
    expect(h.sent[0]!.kind).toBe("document");
  });

  it("T1863 C13 50 MB 정확히인 .pdf 는 문서", async () => {
    sized("a.pdf", MAX_FILE_BYTES);
    const h = harness();
    await h.call({ path: "a.pdf" });
    expect(h.sent[0]!.kind).toBe("document");
  });

  it("T1863 C14 50 MB + 1 바이트는 실패, 크기와 한도를 말한다", async () => {
    sized("huge.bin", MAX_FILE_BYTES + 1);
    const h = harness();
    await expect(h.call({ path: "huge.bin" })).rejects.toThrow(/The file is 50\.0 MB; files over 50 MB cannot be sent/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C15 작은 .webp·.jpeg(대문자 확장자 포함)는 사진", async () => {
    sized("a.webp", 10);
    sized("b.JPEG", 10);
    const h = harness();
    await h.call({ path: "a.webp" });
    await h.call({ path: "b.JPEG" });
    expect(h.sent.map((f) => f.kind)).toEqual(["photo", "photo"]);
  });
});

describe("T1863 마지막 화면 — 경로 없이", () => {
  function shots(): void {
    fs.mkdirSync(path.join(steps, "2026-12-05"), { recursive: true });
    fs.mkdirSync(path.join(steps, "2026-12-06"), { recursive: true });
    fs.writeFileSync(path.join(steps, "2026-12-05", "23-59-59-999.jpg"), "x");
    fs.writeFileSync(path.join(steps, "2026-12-06", "01-00-00-000.jpg"), "x");
    fs.writeFileSync(path.join(steps, "2026-12-06", "23-59-59-999.jpg"), "x");
    fs.writeFileSync(path.join(steps, "2026-12-06", "23-59-59-999-2.jpg"), "x");
    fs.writeFileSync(path.join(steps, "2026-12-06", "notes.txt"), "x");
  }

  it("T1863 C16 가장 최근 화면을 사진으로 보내고, 결과에는 시각만 — 단계 기록 경로는 없다", async () => {
    shots();
    const h = harness();
    const text = await h.call({ last_screenshot: true });
    expect(h.sent[0]!.path).toBe(path.join(steps, "2026-12-06", "23-59-59-999-2.jpg"));
    expect(h.sent[0]!.kind).toBe("photo");
    expect(text).toContain("2026-12-06 23:59:59");
    expect(text).not.toContain(steps);
    expect(text).not.toContain("browser-steps");
  });

  it("T1863 C16 latestStepPicture 는 날짜 폴더 이름순 마지막, 같은 ms 면 -n 이 큰 것", () => {
    shots();
    expect(latestStepPicture(steps)).toEqual({ path: path.join(steps, "2026-12-06", "23-59-59-999-2.jpg"), taken: "2026-12-06 23:59:59" });
  });

  it("T1863 C17 단계 기록이 없거나 비면 실패, 경로 없음", async () => {
    const h = harness();
    const missing = await h.call({ last_screenshot: true }).catch((error: unknown) => String(error));
    expect(missing).toMatch(/no screenshot/);
    expect(missing).not.toContain(steps);
    fs.mkdirSync(path.join(steps, "2026-12-06"), { recursive: true });
    await expect(h.call({ last_screenshot: true })).rejects.toThrow(/no screenshot/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1914 S1 단계 기록 폴더가 링크 아래에 있어도 화면은 실경로로 넘긴다", async () => {
    const real = path.join(root, "real-steps");
    fs.mkdirSync(path.join(real, "2026-12-06"), { recursive: true });
    fs.writeFileSync(path.join(real, "2026-12-06", "01-00-00-000.jpg"), "x");
    fs.mkdirSync(path.dirname(steps), { recursive: true });
    fs.symlinkSync(real, steps);
    const h = harness({ trust: CRON });
    await h.call({ last_screenshot: true });
    const shot = path.join(steps, "2026-12-06", "01-00-00-000.jpg");
    expect(h.attached[0]!.path).toBe(fs.realpathSync(shot));
    expect(h.attached[0]!.path).toBe(path.join(real, "2026-12-06", "01-00-00-000.jpg"));
  });

  it("T1914 S2 링크 없는 단계 기록 폴더면 경로 값이 지금과 같다", async () => {
    shots();
    const h = harness();
    await h.call({ last_screenshot: true });
    expect(h.sent[0]!.path).toBe(path.join(steps, "2026-12-06", "23-59-59-999-2.jpg"));
  });
});

describe("T1863 경로 — 예약 → Telegram → 터미널", () => {
  it("T1863 C18 예약 실행(채널 기록 cli)은 결과에 싣는다 — 보내지 않는다", async () => {
    const h = harness({ trust: CRON, channel: "cli" });
    const text = await h.call({ path: "docs/notes.txt" });
    expect(h.shelf.attach).toHaveBeenCalledTimes(1);
    expect((h.shelf.attach as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe("run-1");
    expect(h.sender.sendFileForRun).not.toHaveBeenCalled();
    expect(text).toMatch(/Attached notes\.txt: it will be sent as a document with this run's result/);
  });

  it("T1863 C19 예약 실행인데 결과 배달이 없으면 실패 — 보내지 않았다고 말한다", async () => {
    const h = harness({ trust: CRON, channel: "cli", scheduled: false });
    await expect(h.call({ path: "docs/notes.txt" })).rejects.toThrow(/The file was not sent/);
    expect(h.sender.sendFileForRun).not.toHaveBeenCalled();
  });

  it("T1863 C20 소유자 터미널은 보내지 않고 경로를 보여 주라고 한다", async () => {
    const h = harness({ channel: "cli" });
    const text = await h.call({ path: "docs/notes.txt" });
    expect(h.portCalls()).toBe(0);
    expect(text).toContain("Give the user the file's path instead");
    expect(text).toContain(path.join(project, "docs", "notes.txt"));
  });

  it("T1863 C20 터미널도 범위 판정은 같다 — 밖 경로는 실패", async () => {
    const h = harness({ channel: "cli" });
    await expect(h.call({ path: path.join(outside, "secret.txt") })).rejects.toThrow(/not inside this project's folder/);
  });

  it("T1863 C21 터미널의 last_screenshot 은 경로 없이 keep 안내", async () => {
    fs.mkdirSync(path.join(steps, "2026-12-06"), { recursive: true });
    fs.writeFileSync(path.join(steps, "2026-12-06", "10-00-00-000.jpg"), "x");
    const h = harness({ channel: "cli" });
    const text = await h.call({ last_screenshot: true });
    expect(h.portCalls()).toBe(0);
    expect(text).toContain("keep: true");
    expect(text).not.toContain(steps);
  });

  it("PM-16 T1863 C22 제3자 세션은 표를 거치지 않고 불러도 거절된다", async () => {
    const h = harness({ trust: THIRD });
    await expect(h.call({ path: "docs/notes.txt" })).resolves.toMatch(/people other than the owner read it/);
    expect(h.portCalls()).toBe(0);
  });

  it("T1863 C23 채널이 실패 값을 돌려주면 도구 실패로 전한다", async () => {
    const h = harness({ sendResult: { ok: false, reason: "chat not found" } });
    await expect(h.call({ path: "docs/notes.txt" })).rejects.toThrow(/The file was not sent: chat not found/);
  });

  it("T1863 진행 중인 run 이 없으면 실패", async () => {
    const h = harness({ runId: undefined });
    await expect(h.call({ path: "docs/notes.txt" })).rejects.toThrow(/The file was not sent/);
    expect(h.portCalls()).toBe(0);
  });
});

describe("T1863 관측 — 이유 코드만, 경로·설명은 남기지 않는다", () => {
  it("T1863 O1 sent·attached·refused 가 각 한 번, 필드에 경로·caption 이 없다", async () => {
    const live = harness();
    await live.call({ path: "docs/notes.txt", caption: "비밀설명" });
    const cron = harness({ trust: CRON, channel: "cli" });
    await cron.call({ path: "docs/notes.txt" });
    const refused = harness({ trust: CRON, channel: "cli" });
    await refused.call({ path: "memory.md" }).catch(() => undefined);
    await refused.call({ path: path.join(outside, "secret.txt") }).catch(() => undefined);
    sized("huge.bin", MAX_FILE_BYTES + 1);
    await refused.call({ path: "huge.bin" }).catch(() => undefined);

    const events = (h: { logger: InMemoryStructuredLogger }, name: string) => h.logger.snapshot().filter((e) => e.event === name);
    expect(events(live, "send_file.sent")).toHaveLength(1);
    expect(events(cron, "send_file.attached")).toHaveLength(1);
    expect(events(refused, "send_file.refused").map((e) => e["reason"])).toEqual(["personal-layer", "outside-project", "too-large"]);
    const all = JSON.stringify([live, cron, refused].flatMap((h) => h.logger.snapshot()));
    expect(all).not.toContain(project);
    expect(all).not.toContain("notes.txt");
    expect(all).not.toContain("비밀설명");
  });
});
