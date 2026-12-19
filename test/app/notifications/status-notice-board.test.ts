/**
 * T-1824 — 상태 알림 등록판. 등록한 항목이 등록 순서대로 나오고, 쓰기 실패는 기동당 한 번 소유자에게 알린다.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StatusNoticeBoard } from "../../../src/app/notifications/status-notice-board.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

let logger: InMemoryStructuredLogger;
let board: StatusNoticeBoard;

beforeEach(() => {
  logger = new InMemoryStructuredLogger();
  board = new StatusNoticeBoard({ logger });
});

const words = (store: string) => ({ line: (n: number) => `${store} 실패 ${n}회`, ownerLine: `${store} 쓰기가 실패합니다` });

describe("StatusNoticeBoard (T-1824)", () => {
  it("SN-B1 watch 는 물을 때마다 읽는다 — 없던 문장이 생기면 다음 물음에 나온다", async () => {
    let line: string | undefined;
    board.watch("a", () => line);
    expect(await board.current()).toEqual([]);
    line = "목록을 읽을 수 없습니다";
    expect(await board.current()).toEqual([{ id: "a", text: "목록을 읽을 수 없습니다" }]);
    line = undefined;
    expect(await board.current()).toEqual([]);
  });

  it("SN-B2 등록 순서대로 나온다 (watch · countWrites · record)", async () => {
    const failures = new WriteFailureCount();
    board.watch("A", async () => "a");
    board.countWrites("B", failures, words("b"));
    board.record("C", "c");
    failures.record();
    expect((await board.current()).map((n) => n.id)).toEqual(["A", "B", "C"]);
  });

  it("SN-B3 쓰기 실패 수가 0 이면 나오지 않고, n 이면 문장에 n 이 들어간다", async () => {
    const failures = new WriteFailureCount();
    board.countWrites("s", failures, words("세션"));
    expect(await board.current()).toEqual([]);
    failures.record();
    failures.record();
    failures.record();
    expect(await board.current()).toEqual([{ id: "s", text: "세션 실패 3회" }]);
  });

  it("SN-B4 record 는 같은 문장을 한 번만 남기고 처음 기록한 순서를 지킨다", async () => {
    board.record("d", "첫째");
    board.record("d", "첫째");
    board.record("d", "둘째");
    expect(await board.current()).toEqual([
      { id: "d", text: "첫째" },
      { id: "d", text: "둘째" },
    ]);
  });

  it("SN-B5 connect 전 첫 실패는 보관했다가 connect 순간 한 번 보낸다", () => {
    const failures = new WriteFailureCount();
    board.countWrites("s", failures, words("세션"));
    failures.record();
    const send = vi.fn();
    board.connect(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("세션 쓰기가 실패합니다");
  });

  it("SN-B6 connect 뒤에는 첫 실패에 한 번만 보낸다 — 이어지는 실패는 보내지 않는다", () => {
    const failures = new WriteFailureCount();
    board.countWrites("s", failures, words("세션"));
    const send = vi.fn();
    board.connect(send);
    for (let i = 0; i < 6; i += 1) failures.record();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toContain("세션");
  });

  it("SN-B6b 등록 전에 이미 실패한 수가 있으면 등록할 때 한 번 알린다", () => {
    const failures = new WriteFailureCount();
    failures.record();
    board.countWrites("log", failures, words("로그"));
    const send = vi.fn();
    board.connect(send);
    failures.record();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("SN-B7 서로 다른 저장소는 각자 한 번씩 알린다", () => {
    const a = new WriteFailureCount();
    const b = new WriteFailureCount();
    board.countWrites("a", a, words("가"));
    board.countWrites("b", b, words("나"));
    const send = vi.fn();
    board.connect(send);
    a.record();
    b.record();
    a.record();
    expect(send.mock.calls.map((c) => c[0])).toEqual(["가 쓰기가 실패합니다", "나 쓰기가 실패합니다"]);
  });

  it("SN-B8 watch·record 항목은 판이 소유자에게 보내지 않는다 (원래 소스가 알린다)", async () => {
    const send = vi.fn();
    board.connect(send);
    board.watch("w", () => "읽을 수 없음");
    board.record("r", "깨진 파일");
    await board.current();
    expect(send).not.toHaveBeenCalled();
  });

  it("SN-B9 보내기가 던지거나 거부해도 던지지 않고 경고 로그를 남기며, 다음 저장소의 첫 실패는 여전히 보낸다", async () => {
    const a = new WriteFailureCount();
    const b = new WriteFailureCount();
    const c = new WriteFailureCount();
    board.countWrites("a", a, words("가"));
    board.countWrites("b", b, words("나"));
    board.countWrites("c", c, words("다"));
    const send = vi
      .fn<(text: string) => Promise<void> | void>()
      .mockImplementationOnce(() => {
        throw new Error("sync");
      })
      .mockImplementationOnce(() => Promise.reject(new Error("async")))
      .mockImplementation(() => undefined);
    board.connect(send);
    expect(() => a.record()).not.toThrow();
    expect(() => b.record()).not.toThrow();
    await Promise.resolve();
    c.record();
    expect(send).toHaveBeenCalledTimes(3);
    await expect(board.current()).resolves.toHaveLength(3);
    const warned = logger.snapshot().filter((e) => e.event === "status_notice.owner_notice_failed");
    expect(warned.map((e) => e["id"])).toEqual(["a", "b"]);
  });

  it("SN-B10 connect 를 두 번 불러도 보관분은 두 번 나가지 않는다", () => {
    const failures = new WriteFailureCount();
    board.countWrites("s", failures, words("세션"));
    failures.record();
    const send = vi.fn();
    board.connect(send);
    board.connect(send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("SN-B11 watch 읽기가 던지면 그 항목만 빠지고 경고 로그를 남긴다", async () => {
    board.watch("bad", () => {
      throw new Error("read broke");
    });
    board.record("ok", "남은 문장");
    expect(await board.current()).toEqual([{ id: "ok", text: "남은 문장" }]);
    expect(logger.snapshot().some((e) => e.event === "status_notice.read_failed")).toBe(true);
  });
});
