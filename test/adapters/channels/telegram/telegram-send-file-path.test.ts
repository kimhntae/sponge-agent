/**
 * T-2437 — `send_file` 이 판정한 파일만 Telegram 으로 올라간다. 도구와 전송은 실물이고, 판정과 업로드 사이에 한 번 바꾼다.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Api } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { createSendFileTool } from "../../../../src/adapters/tools/delivery/send-file-tool.js";
import { MAX_FILE_BYTES, type OutgoingFile } from "../../../../src/contracts/channels/file-send.js";
import type { MessageOpResult } from "../../../../src/contracts/channels/message-ops.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { resolveBin } from "../../../helpers/git-env.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const LEAKS = /\.nofollow|\/proc\/self\/fd|\/\.vol\//;
const SECRET = "SECRET-MARK";
const LIVE: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };

let tmp: string;
let project: string;
let report: string;

function put(target: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

beforeEach(() => {
  tmp = fs.realpathSync.native(makeTempDir("sponge-send-path-"));
  project = path.join(tmp, "data/projects/daily");
  report = path.join(project, "work/out/report.txt");
  put(report, "mine");
  put(path.join(project, "memory.md"), SECRET);
  for (const zone of Object.values(zones())) put(path.join(zone, "report.txt"), SECRET);
});
afterEach(() => cleanupDir(tmp));

const zones = () => ({
  "봉인 구역": path.join(tmp, "data/config"),
  "다른 프로젝트의 집": path.join(tmp, "data/projects/other/work"),
  "승인하지 않은 집 밖": path.join(tmp, "outside"),
});

function setup() {
  const logger = new InMemoryStructuredLogger();
  const api = {
    sendPhoto: vi.fn().mockResolvedValue({ message_id: 1 }),
    sendDocument: vi.fn().mockResolvedValue({ message_id: 2 }),
  };
  const sender = new TelegramSender(api as never, logger);
  const calls = (): number => api.sendPhoto.mock.calls.length + api.sendDocument.mock.calls.length;
  const failures = () => logger.snapshot().filter((entry) => entry.event === "telegram.send.file_failed");
  return { logger, api, sender, calls, failures };
}

/** 도구가 파일을 넘긴 순간 `swap` 을 부르고, 그다음에 실제 전송이 돈다. */
function sendTool(at: ReturnType<typeof setup>, trust: SessionTrust, swap: () => void, projectDir = project) {
  const results: Promise<MessageOpResult>[] = [];
  const deliver = (file: OutgoingFile): Promise<MessageOpResult> => {
    swap();
    const sent = at.sender.sendFile({ chatId: 7 }, file);
    results.push(sent);
    return sent;
  };
  const tool = createSendFileTool({
    projectDir,
    workingDir: projectDir,
    stepsDir: path.join(tmp, "steps"),
    getTrust: () => trust,
    getRunId: () => "run-1",
    getChannelType: () => "telegram",
    live: { telegram: { sendFileForRun: (_runId, file) => deliver(file) } },
    scheduled: () => ({ attach: (_runId, file) => void deliver(file) }),
    logger: at.logger,
  });
  return { results, call: () => tool.execute({ path: "work/out/report.txt" }, new AbortController().signal) };
}

const settled = (run: Promise<unknown>): Promise<string> =>
  run.then(String, (error: unknown) => (error instanceof Error ? error.message : String(error)));

describe("T-2437 바꿔치기", () => {
  it.each<keyof ReturnType<typeof zones>>(["봉인 구역", "다른 프로젝트의 집", "승인하지 않은 집 밖"])(
    "PM-06 TS-2 도구가 파일을 넘긴 뒤 폴더가 %s 로 가는 링크가 되면 아무것도 보내지 않는다",
    async (zone) => {
      const at = setup();
      const { call } = sendTool(at, LIVE, () => {
        fs.renameSync(path.dirname(report), path.join(project, "work/aside"));
        fs.symlinkSync(zones()[zone], path.dirname(report));
      });
      const text = await settled(call());
      expect(at.calls()).toBe(0);
      expect(text).toContain("ELOOP");
      expect(text + JSON.stringify(at.logger.snapshot())).not.toContain(SECRET);
    },
  );

  it("PM-25 TS-3 예약 실행이 붙인 파일이 개인 기억으로 가는 링크가 되면 보내지 않는다", async () => {
    const at = setup();
    const { call, results } = sendTool(at, CRON, () => {
      fs.unlinkSync(report);
      fs.symlinkSync(path.join(project, "memory.md"), report);
    });
    const text = await settled(call());
    expect(results).toHaveLength(1);
    const sent = await results[0]!;
    expect(sent.ok).toBe(false);
    expect(at.calls()).toBe(0);
    expect(text + JSON.stringify([sent, at.logger.snapshot()])).not.toContain(SECRET);
  });

  it("PM-07 TS-5 프로젝트 폴더를 처음부터 링크로 열었으면 그대로 보낸다", async () => {
    const at = setup();
    const linked = path.join(tmp, "linked");
    fs.symlinkSync(project, linked);
    const { call } = sendTool(at, LIVE, () => undefined, linked);
    await call();
    expect(at.api.sendDocument).toHaveBeenCalledTimes(1);
    const upload = at.api.sendDocument.mock.calls[0]![1] as { toRaw(): Promise<Uint8Array> };
    expect(Buffer.from(await upload.toRaw()).toString()).toBe("mine");
  });
});

describe("T-2437 읽지 못한 파일", () => {
  const CASES: Readonly<Record<string, readonly [string, () => void]>> = {
    링크: ["ELOOP", () => {
      fs.unlinkSync(report);
      fs.symlinkSync(path.join(project, "memory.md"), report);
    }],
    없음: ["ENOENT", () => fs.unlinkSync(report)],
    폴더: ["not-a-file", () => {
      fs.unlinkSync(report);
      fs.mkdirSync(report);
    }],
    FIFO: ["not-a-file", () => {
      fs.unlinkSync(report);
      execFileSync(resolveBin("mkfifo"), [report]);
    }],
    "상한 초과": ["too-large", () => fs.truncateSync(report, MAX_FILE_BYTES + 1)],
  };

  it.each(Object.keys(CASES))("TS-4 %s — 던지지 않고 코드만 말한다", { timeout: 5_000 }, async (name) => {
    const [code, spoil] = CASES[name]!;
    spoil();
    const at = setup();
    const sent = await at.sender.sendFile({ chatId: 7 }, { path: report, name: "report.txt", kind: "document", caption: "비밀 설명" });
    expect(sent).toMatchObject({ ok: false, reason: expect.stringContaining(code) });
    expect(at.calls()).toBe(0);
    expect(at.failures()).toHaveLength(1);
    const said = JSON.stringify([sent, at.failures()]);
    expect(JSON.stringify(at.failures())).toContain(code);
    for (const hidden of [tmp, "report.txt", "비밀 설명"]) expect(said).not.toContain(hidden);
    expect(said).not.toMatch(LEAKS);
  });
});

describe("T-2437 올라가는 요청", () => {
  let server: http.Server;
  let requests: { url: string; body: Buffer }[];

  beforeEach(async () => {
    requests = [];
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ url: request.url ?? "", body: Buffer.concat(chunks) });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(() => new Promise<void>((resolve) => void server.close(() => resolve())));

  it.each([["photo", "sendPhoto"], ["document", "sendDocument"]] as const)("TS-1 %s 의 바이트와 이름이 그대로 간다", async (kind, method) => {
    const bytes = Buffer.from([0x00, 0xff, 0x0a, 0x0d, 0x80, 0x00, 0x41]);
    const target = path.join(project, "work/raw.bin");
    put(target, bytes);
    const logger = new InMemoryStructuredLogger();
    const api = new Api("1:T", { apiRoot: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` });
    const sent = await new TelegramSender(api, logger).sendFile(
      { chatId: 7, topicId: 42 },
      { path: target, name: "주간 보고서.png", kind, caption: "이번 주" },
    );
    expect(sent).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`/bot1:T/${method}`);
    const { body } = requests[0]!;
    expect(body.includes(Buffer.concat([Buffer.from("\r\n\r\n"), bytes, Buffer.from("\r\n")]))).toBe(true);
    const text = body.toString("utf8");
    expect(text).toContain("주간 보고서.png");
    expect(text).toMatch(/name="message_thread_id"\r\n\r\n42\r\n/);
    expect(text).toMatch(/name="caption"\r\n\r\n이번 주\r\n/);
    expect(logger.snapshot().filter((entry) => entry.event === "telegram.send.file_failed")).toEqual([]);
  });
});
