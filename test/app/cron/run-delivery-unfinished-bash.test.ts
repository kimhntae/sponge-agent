import koCron from "../../../src/contracts/copy/ko/cron.json" with { type: "json" };
import enCron from "../../../src/contracts/copy/en/cron.json" with { type: "json" };
import { describe, expect, it, vi } from "vitest";
import { CronRunDelivery, type CronJobLookup } from "../../../src/app/cron/run-delivery.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";

// T-1194 — a cron result that did not finish lists the bash runs that ended before it stopped.

const CRON_KEY = "project:daily:cron:abc";
const ORIGIN = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };
const job: CronJobLookup = { id: "cron:abc", name: "아침 브리핑", origin: ORIGIN };

function makeHarness() {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const deliver = vi.fn(async (_target: unknown, _text: string): Promise<DeliveryOutcome> => ({ status: "held" }));
  const service = new CronRunDelivery({
    locale: "ko",
    subscribe: (l) => {
      listener = l;
      return () => {
        listener = undefined;
      };
    },
    port: { deliver },
    logger: new InMemoryStructuredLogger(),
    getJob: (sessionKey) => (sessionKey === CRON_KEY ? job : undefined),
  });
  service.start();
  return { service, emit: (e: RuntimeEvent) => listener?.(e), deliver };
}

const base = (sessionKey: string, runId = "r1") => ({
  runId,
  sessionId: "s1",
  sessionKey,
  at: "2026-09-12T00:00:00.000Z",
});

const assistant = (text: string, runId = "r1"): RuntimeEvent => ({
  ...base(CRON_KEY, runId),
  stream: "assistant",
  data: { phase: "message", attempt: 1, model: "m", text },
});
const completed = (runId = "r1"): RuntimeEvent => ({
  ...base(CRON_KEY, runId),
  stream: "run.completed",
  data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
});

describe("CronRunDelivery — 끝나지 못한 예약의 마친 bash (T-1194)", () => {
  // Imported, not read from disk, so a catalog edit selects this test under `vitest --changed` (T-1599). Only the
  // string leaves are kept — the lines below look up flat keys.
  const strings = (catalog: Record<string, unknown>): Record<string, string> =>
    Object.fromEntries(Object.entries(catalog).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const ko = strings(koCron);
  const en = strings(enCron);
  const KEYS = ["finishedBashHeader", "finishedBashOk", "finishedBashFailed", "finishedBashOmitted"];
  const okLine = (command: string) => ko.finishedBashOk!.replace("{{command}}", command);
  const failLine = (command: string, code: number) =>
    ko.finishedBashFailed!.replace("{{command}}", command).replace("{{code}}", String(code));

  const start = (id: string, toolName: string, command: string, runId = "r1"): RuntimeEvent => ({
    ...base(CRON_KEY, runId),
    stream: "tool.start",
    data: { toolUseId: id, toolName, args: { command } },
  });
  const done = (id: string, result: string, isError = false, runId = "r1"): RuntimeEvent => ({
    ...base(CRON_KEY, runId),
    stream: "tool.done",
    data: { toolUseId: id, result, isError },
  });
  const failed = (runId = "r1", message = "boom"): RuntimeEvent => ({
    ...base(CRON_KEY, runId),
    stream: "run.failed",
    data: { phase: "error", message },
  });
  const aborted = (runId = "r1", reason = "timeout"): RuntimeEvent => ({
    ...base(CRON_KEY, runId),
    stream: "run.aborted",
    data: { phase: "aborted", reason },
  });
  const unfinished = (reason: string) => `⏰ [daily] 아침 브리핑\n\n⚠️ 끝나지 못함: ${reason}`;

  async function bodiesOf(events: RuntimeEvent[], count = 1): Promise<string[]> {
    const { emit, deliver } = makeHarness();
    for (const e of events) emit(e);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(count));
    return deliver.mock.calls.map((c) => String((c as unknown[])[1]));
  }

  it("T-2014 B2 끝나지 못한 실행의 본문은 sponge 의 보통 글이라고 포트에 알린다", async () => {
    for (const ending of [failed(), aborted()]) {
      const { emit, deliver } = makeHarness();
      for (const e of [start("t1", "bash", "rm *_old.txt"), done("t1", "exit code: 0"), ending]) emit(e);
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
      const call = deliver.mock.calls[0] as unknown as unknown[];
      expect(call[1]).toContain("rm *_old.txt");
      expect(call.slice(2)).toEqual([undefined, "plain"]);
    }
  });

  it("B1: 성공한 bash 가 있으면 run.failed 본문에 적는다", async () => {
    const [body] = await bodiesOf([start("t1", "bash", "python crawl.py"), done("t1", "ok\nexit code: 0"), failed()]);
    expect(body).toBe(`${unfinished("boom")}\n${ko.finishedBashHeader}\n${okLine("python crawl.py")}`);
  });

  it("B2: 종료코드가 0 이 아니면 종료코드를 적고 성공 문구는 없다", async () => {
    const [body] = await bodiesOf([start("t1", "bash", "python crawl.py"), done("t1", "err\nexit code: 2"), failed()]);
    expect(body).toContain(failLine("python crawl.py", 2));
    expect(body).not.toContain(okLine("python crawl.py"));
  });

  it("B3: run.aborted 도 같은 모양이다", async () => {
    const [body] = await bodiesOf([start("t1", "bash", "python crawl.py"), done("t1", "x\nexit code: 0"), aborted()]);
    expect(body).toBe(
      `${unfinished("실행 시간 제한을 넘었습니다")}\n${ko.finishedBashHeader}\n${okLine("python crawl.py")}`,
    );
  });

  it("B4: 끝나지 않은 bash 는 적지 않는다", async () => {
    const [body] = await bodiesOf([start("t1", "bash", "sleep 999"), aborted()]);
    expect(body).toBe(unfinished("실행 시간 제한을 넘었습니다"));
  });

  it("B5: 종료코드가 없는 결과는 목록에 없다", async () => {
    const [body] = await bodiesOf([start("t1", "bash", "x"), done("t1", "timed out", true), failed()]);
    expect(body).toBe(unfinished("boom"));
  });

  it("B6: bash 가 아닌 도구는 적지 않는다", async () => {
    const [body] = await bodiesOf([
      start("t1", "read_file", "a"),
      done("t1", "exit code: 0"),
      start("t2", "web_fetch", "b"),
      done("t2", "exit code: 0"),
      failed(),
    ]);
    expect(body).toBe(unfinished("boom"));
  });

  it("B7: MCP 브리지 이름 mcp__sponge__bash 도 bash 다", async () => {
    const [body] = await bodiesOf([
      start("t1", "mcp__sponge__bash", "python crawl.py"),
      done("t1", "ok\nexit code: 0"),
      failed(),
    ]);
    expect(body).toContain(okLine("python crawl.py"));
  });

  it("B8: 5줄까지, 마지막 5개를 남기고 생략 수를 적는다", async () => {
    const events: RuntimeEvent[] = [];
    for (let i = 1; i <= 7; i++) events.push(start(`t${i}`, "bash", `cmd${i}`), done(`t${i}`, "exit code: 0"));
    const [body] = await bodiesOf([...events, failed()]);
    expect(body).not.toContain("cmd1");
    expect(body).not.toContain("cmd2");
    for (let i = 3; i <= 7; i++) expect(body).toContain(okLine(`cmd${i}`));
    expect(body).toContain(ko.finishedBashOmitted!.replace("{{count}}", "2"));
    expect((body ?? "").split("\n").filter((l) => l.startsWith("• "))).toHaveLength(5);
  });

  it("B9: 명령은 첫 줄 앞 60자만 적는다", async () => {
    const [body] = await bodiesOf([
      start("t1", "bash", `${"a".repeat(100)}\nsecond-line`),
      done("t1", "exit code: 0"),
      failed(),
    ]);
    expect(body).not.toContain("second-line");
    expect(body).toContain("a".repeat(60));
    expect(body).not.toContain("a".repeat(61));
  });

  it("B10: run.completed 본문은 그대로다", async () => {
    const [body] = await bodiesOf([
      start("t1", "bash", "python crawl.py"),
      done("t1", "exit code: 0"),
      assistant("끝"),
      completed(),
    ]);
    expect(body).not.toContain(ko.finishedBashHeader);
  });

  it("B11: 어떤 종료든 뒤에는 기록이 남지 않는다", async () => {
    for (const end of [completed(), failed(), aborted()]) {
      const { emit, deliver } = makeHarness();
      emit(start("t1", "bash", "python crawl.py"));
      emit(done("t1", "exit code: 0"));
      emit(assistant("본문"));
      emit(end);
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
      emit(failed());
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
      expect(String((deliver.mock.calls[1] as unknown[])[1])).toBe(unfinished("boom"));
    }
  });

  it("B12: run 끼리 섞이지 않는다", async () => {
    const bodies = await bodiesOf(
      [
        start("a1", "bash", "cmd-A", "rA"),
        start("b1", "bash", "cmd-B", "rB"),
        done("a1", "exit code: 0", false, "rA"),
        done("b1", "exit code: 0", false, "rB"),
        failed("rA"),
        failed("rB"),
      ],
      2,
    );
    expect(bodies[0]).toContain("cmd-A");
    expect(bodies[0]).not.toContain("cmd-B");
    expect(bodies[1]).toContain("cmd-B");
    expect(bodies[1]).not.toContain("cmd-A");
  });

  it("B13: 짝 없는 tool.done 은 무시한다", async () => {
    const [body] = await bodiesOf([done("zzz", "exit code: 0"), failed()]);
    expect(body).toBe(unfinished("boom"));
  });

  it("B14: cron 이 아닌 세션의 이벤트는 배달하지 않는다", async () => {
    const { emit, deliver } = makeHarness();
    const other = "project:daily:tg:7";
    emit({ ...base(other), stream: "tool.start", data: { toolUseId: "t1", toolName: "bash", args: { command: "x" } } });
    emit({ ...base(other), stream: "run.failed", data: { phase: "error", message: "boom" } });
    await new Promise((r) => setTimeout(r, 5));
    expect(deliver).not.toHaveBeenCalled();
  });

  it("BC1: ko·en 문구 키가 짝을 이룬다", () => {
    for (const key of KEYS) {
      expect(ko[key]?.length ?? 0).toBeGreaterThan(0);
      expect(en[key]?.length ?? 0).toBeGreaterThan(0);
    }
  });
});
