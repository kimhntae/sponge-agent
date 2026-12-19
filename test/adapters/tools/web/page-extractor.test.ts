/**
 * HTML 변환을 멈출 수 있는 자식 프로세스에서 돌린다 (T-2067). 실제 프로세스를 띄운다.
 * 설계 §3 D1·D1f. 케이스 ID 는 설계 §5 를 따른다.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { extractHtml, type ExtractHtmlParams } from "../../../../src/adapters/tools/web/fetch-utils.js";
import { createPageExtractor, type ExtractPageParams } from "../../../../src/adapters/tools/web/page-extractor.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";

class FakeAwakeTimer implements AwakeTimer {
  readonly calls: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  awakeTimeout(ms: number, fire: () => void): () => void {
    const cancel = vi.fn();
    this.calls.push({ ms, fire, cancel });
    return cancel;
  }
}

/** 이 파일이 띄운 자식 프로세스와 그중 끝난 수. */
const workers: ChildProcess[] = [];
let exited = 0;
const onStart = (child: ChildProcess): void => {
  workers.push(child);
  child.once("exit", () => {
    exited += 1;
  });
};
/** 띄운 자식을 세는 extractor. */
const extractor = (options: Parameters<typeof createPageExtractor>[0] = {}) => createPageExtractor({ ...options, onStart });
/** 지금까지 띄운 워커가 모두 끝났다. */
const allExited = () => vi.waitFor(() => expect(exited).toBe(workers.length), { timeout: 10_000 });

const ARTICLE = `<html><head><title>Test Page</title></head><body><nav><a href="/home">Home</a></nav><article><h1>Article Title</h1>
<p>This is the main article content with enough text to be readable by the Readability library.</p>
<p>More content here to ensure the article is long enough to be extracted properly. <a href="/more">Read more</a></p>
<ul><li>first point</li><li>second point</li></ul></article></body></html>`;

const params = (overrides: Partial<ExtractPageParams> = {}): ExtractPageParams => ({
  html: ARTICLE,
  url: "https://example.com/post/1",
  extractMode: "markdown",
  readability: true,
  maxChars: 50_000,
  signal: new AbortController().signal,
  ...overrides,
});

/** 실제 기계에서 오래 걸리는 모양들 (§2). */
const SLOW = {
  nestedText: "<div>x".repeat(400),
  manyBreaks: `${"<div>".repeat(50)}${"x<br>".repeat(20_000)}`,
  strayCloses: `${"<div>".repeat(5_000)}${"</i>".repeat(240_000)}x`,
};

describe("page-extractor", () => {
  it.each([
    ["markdown", true],
    ["text", true],
    ["markdown", false],
  ] as const)("HPW-01 보통 페이지는 직접 부른 결과와 같다 — %s · readability %s", async (extractMode, readability) => {
    const page: ExtractHtmlParams = { html: ARTICLE, url: "https://example.com/post/1", extractMode, readability };
    expect(await extractor()(params(page))).toEqual(await extractHtml(page));
    await allExited();
  });

  it("HPW-02 호출마다 프로세스 하나, 동시에 불러도 자기 글을 받는다", async () => {
    const timer = new FakeAwakeTimer();
    const extract = extractor({ timer });
    const before = workers.length;
    const pages = ["one", "two", "three", "four"].map((word) => `<html><body><p>page ${word}</p></body></html>`);
    const results = await Promise.all(pages.map((html) => extract(params({ html, readability: false }))));
    expect(results.map((result) => result.text)).toEqual(["page one", "page two", "page three", "page four"]);
    expect(workers.length - before).toBe(4);
    await allExited();
    for (const call of timer.calls) expect(call.cancel).toHaveBeenCalled();
  });

  it("HPW-03 준비까지와 페이지를 따로 재고, 페이지 한도가 지나면 보통 글로 바꾼다", async () => {
    const timer = new FakeAwakeTimer();
    const running = extractor({ timer, limitMs: 1_234 })(params({ html: SLOW.nestedText }));
    await vi.waitFor(() => expect(timer.calls).toHaveLength(2), { timeout: 30_000 });
    expect(timer.calls.map((call) => call.ms)).toEqual([30_000, 1_234]);
    expect(timer.calls[0]!.cancel).toHaveBeenCalled();
    timer.calls[1]!.fire();
    const result = await running;
    expect(result).toMatchObject({ extractor: "plain", skipped: "too-slow" });
    expect(result.text).toContain("x");
    await allExited();
  });

  it("HPW-04 준비 시간이 지나도 던지지 않고 보통 글로 바꾼다", async () => {
    const timer = new FakeAwakeTimer();
    const running = extractor({ timer })(params());
    expect(timer.calls.map((call) => call.ms)).toEqual([30_000]);
    timer.calls[0]!.fire();
    const result = await running;
    expect(result).toMatchObject({ extractor: "plain", skipped: "too-slow" });
    expect(result.text).toContain("main article content");
    await allExited();
  });

  it.each(Object.entries(SLOW))("HPW-05 실제로 느린 모양 %s 도 끝나고 글이 남는다", async (_name, html) => {
    const started = performance.now();
    const result = await extractor()(params({ html }));
    expect(performance.now() - started).toBeLessThan(60_000);
    expect(result.text).not.toBe("");
    await allExited();
  }, 90_000);

  it("HPW-06 도는 동안 이 프로세스의 스레드는 멈추지 않는다", async () => {
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 20);
    try {
      await extractor()(params({ html: SLOW.nestedText }));
    } finally {
      clearInterval(beat);
    }
    expect(longest).toBeLessThan(1_000);
    await allExited();
  }, 90_000);

  it("HPW-07 메모리 한도를 넘으면 out-of-memory, 이 프로세스는 계속된다", async () => {
    // A long base address resolved into every link: about 40,000 × 200,000 characters of text.
    const html = `<base href="https://a.test/${"p/".repeat(100_000)}">${"<a href=x>y</a> ".repeat(40_000)}`;
    const result = await extractor({ heapMb: 64, limitMs: 60_000 })(params({ html, readability: false }));
    expect(result).toMatchObject({ extractor: "plain", skipped: "out-of-memory" });
    expect(result.workerError).toBeTypeOf("string");
    expect((await extractor()(params())).extractor).toBe("readability");
    await allExited();
  }, 90_000);

  describe("HPW-08 취소는 그 이유로 던진다", () => {
    it("부르기 전에 취소됨", async () => {
      const controller = new AbortController();
      const reason = new Error("stop");
      controller.abort(reason);
      const before = workers.length;
      await expect(extractor()(params({ signal: controller.signal }))).rejects.toBe(reason);
      expect(workers.length).toBe(before);
    });

    it("준비 전", async () => {
      const timer = new FakeAwakeTimer();
      const controller = new AbortController();
      const reason = new Error("stop");
      const running = extractor({ timer })(params({ signal: controller.signal }));
      controller.abort(reason);
      await expect(running).rejects.toBe(reason);
      await allExited();
      for (const call of timer.calls) expect(call.cancel).toHaveBeenCalled();
    });

    it("변환 중", async () => {
      const timer = new FakeAwakeTimer();
      const controller = new AbortController();
      const reason = new Error("stop");
      const running = extractor({ timer })(params({ html: SLOW.nestedText, signal: controller.signal }));
      await vi.waitFor(() => expect(timer.calls).toHaveLength(2), { timeout: 30_000 });
      controller.abort(reason);
      await expect(running).rejects.toBe(reason);
      await allExited();
      for (const call of timer.calls) expect(call.cancel).toHaveBeenCalled();
    });
  });

  it("HPW-09 결과를 받은 뒤의 취소는 아무 일도 하지 않는다", async () => {
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, "addEventListener");
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const result = await extractor()(params({ signal: controller.signal }));
    controller.abort(new Error("late"));
    expect(result.extractor).toBe("readability");
    expect(removed.mock.calls.length).toBe(added.mock.calls.length);
    await allExited();
  });

  it("HPW-10 돌려주는 글은 maxChars + 1 자까지, 앞부분이다", async () => {
    const words = Array.from({ length: 20_000 }, (_, i) => `w${String(i)}`).join(" ");
    const html = `<html><body><p>${words}</p></body></html>`;
    const result = await extractor()(params({ html, readability: false, maxChars: 100 }));
    expect(result.text.length).toBeLessThanOrEqual(101);
    expect(words.startsWith(result.text)).toBe(true);
    await allExited();
  });
});
