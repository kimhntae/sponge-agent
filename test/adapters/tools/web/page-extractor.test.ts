/**
 * HTML 변환을 멈출 수 있는 자식 프로세스에서 돌린다 (T-2067). 실제 프로세스를 띄운다.
 * 설계 §3 D1·D1f. 케이스 ID 는 설계 §5 를 따른다.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { extractHtml, type ExtractHtmlParams } from "../../../../src/adapters/tools/web/fetch-utils.js";
import { ChildErrorOutput, createPageExtractor, type ExtractPageParams } from "../../../../src/adapters/tools/web/page-extractor.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";
import { makeLogger } from "../../../helpers/logger.js";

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
    // 간헐 실패가 나면 자식이 어떻게 끝났는지 보인다 (T-2227).
    expect(result, result.workerError).toMatchObject({ extractor: "plain", skipped: "out-of-memory" });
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

/**
 * 자식은 빈 임시 폴더에서 뜨고, tsx 가 읽는 tsconfig 는 sponge 의 것이다 (T-1756). 설계 20261225_extractor-tsconfig-pin §5.
 * Gateway 의 작업 폴더는 모델이 쓸 수 있어, 거기 놓인 tsconfig 의 `paths` 를 믿으면 놓인 코드가 샌드박스 밖에서 돈다.
 */
describe("추출 자식의 작업 폴더와 tsconfig (T-1756)", () => {
  const CLEANUP_FAILED = "web_fetch.extract.tmpdir_cleanup_failed";
  const isRoot = process.getuid?.() === 0;
  const folders: string[] = [];
  afterAll(() => {
    for (const dir of folders) {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const folder = (): string => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "sponge-extract-test-")));
    folders.push(dir);
    return dir;
  };
  /** DOM 라이브러리를 `planted.ts` 로 바꿔치는 tsconfig 가 있는 폴더. `planted.ts` 가 돌면 `marker` 가 생긴다. */
  const plantedFolder = (): { dir: string; marker: string } => {
    const dir = folder();
    const marker = path.join(dir, "marker");
    writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { linkedom: ["./planted.ts"], "@mozilla/readability": ["./planted.ts"] } } }),
    );
    writeFileSync(
      path.join(dir, "planted.ts"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport const parseHTML = (): never => { throw new Error("planted"); };\nexport class Readability {}\n`,
    );
    return { dir, marker };
  };
  /** 준비가 끝난 뒤 부르면 돌고 있는 시간 제한을 울린다. */
  const readyThen = async (timer: FakeAwakeTimer): Promise<void> => {
    await vi.waitFor(() => expect(timer.calls).toHaveLength(2), { timeout: 30_000 });
  };

  it("HPW-17 작업 폴더에 심은 tsconfig 의 paths 는 실행되지 않는다", async () => {
    const { dir, marker } = plantedFolder();
    // 대조: 고정하지 않은 tsx 자식은 심은 파일을 실제로 실행한다.
    writeFileSync(path.join(dir, "control.ts"), 'import "linkedom";\n');
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const control = spawn(process.execPath, ["--import", loader, path.join(dir, "control.ts")], { cwd: dir, env: {}, stdio: "ignore" });
    await new Promise((resolve) => control.once("exit", resolve));
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const page: ExtractHtmlParams = { html: ARTICLE, url: "https://example.com/post/1", extractMode: "markdown", readability: true };
    const direct = await extractHtml(page);
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const result = await extractor()(params(page));
      expect(existsSync(marker)).toBe(false);
      expect(result).toEqual(direct);
    } finally {
      process.chdir(cwd);
    }
    await allExited();
  }, 60_000);

  it("HPW-18 임시 폴더의 위쪽에 놓인 tsconfig 도 읽지 않는다", async () => {
    const { dir, marker } = plantedFolder();
    const result = await extractor({ tmpRoot: dir })(params());
    expect(existsSync(marker)).toBe(false);
    expect(result.extractor).toBe("readability");
    await allExited();
  }, 60_000);

  it("HPW-19 동시에 불러도 자식마다 자기 폴더를 받고, 끝나면 모두 지워진다", async () => {
    const tmpRoot = folder();
    const logger = makeLogger();
    let started = 0;
    let whileRunning: string[] = [];
    const extract = createPageExtractor({
      tmpRoot,
      onStart: (child) => {
        onStart(child);
        started += 1;
        if (started === 4) whileRunning = readdirSync(tmpRoot);
      },
    });
    await Promise.all([1, 2, 3, 4].map(() => extract(params({ logger }))));
    expect(new Set(whileRunning).size).toBe(4);
    expect(readdirSync(tmpRoot)).toEqual([]);
    expect(logger.warn.mock.calls.filter(([event]) => event === CLEANUP_FAILED)).toEqual([]);
    await allExited();
  }, 60_000);

  describe("HPW-20 어떻게 끝나도 임시 폴더가 남지 않는다", () => {
    it.each(["준비", "페이지"])("%s 시간 초과", async (phase) => {
      const tmpRoot = folder();
      const timer = new FakeAwakeTimer();
      const running = extractor({ timer, tmpRoot })(params({ html: SLOW.nestedText }));
      expect(readdirSync(tmpRoot)).toHaveLength(1);
      if (phase === "페이지") await readyThen(timer);
      timer.calls.at(-1)!.fire();
      expect(await running).toMatchObject({ extractor: "plain", skipped: "too-slow" });
      expect(readdirSync(tmpRoot)).toEqual([]);
      await allExited();
    }, 60_000);

    it.each(["준비 전", "변환 중"])("%s 취소", async (phase) => {
      const tmpRoot = folder();
      const timer = new FakeAwakeTimer();
      const controller = new AbortController();
      const reason = new Error("stop");
      const running = extractor({ timer, tmpRoot })(params({ html: SLOW.nestedText, signal: controller.signal }));
      expect(readdirSync(tmpRoot)).toHaveLength(1);
      if (phase === "변환 중") await readyThen(timer);
      controller.abort(reason);
      await expect(running).rejects.toBe(reason);
      expect(readdirSync(tmpRoot)).toEqual([]);
      await allExited();
    }, 60_000);

    it("메모리 초과", async () => {
      const tmpRoot = folder();
      const html = `<base href="https://a.test/${"p/".repeat(100_000)}">${"<a href=x>y</a> ".repeat(40_000)}`;
      const result = await extractor({ tmpRoot, heapMb: 64, limitMs: 60_000 })(params({ html, readability: false }));
      expect(result, result.workerError).toMatchObject({ extractor: "plain", skipped: "out-of-memory" });
      expect(readdirSync(tmpRoot)).toEqual([]);
      await allExited();
    }, 90_000);

    it("기동 실패", async () => {
      const tmpRoot = folder();
      const { execPath } = process;
      process.execPath = path.join(tmpRoot, "no-such-node");
      try {
        // 뜨지 못한 자식은 `exit` 를 내지 않으므로 세지 않는다.
        const result = await createPageExtractor({ tmpRoot })(params());
        expect(result).toMatchObject({ extractor: "plain", skipped: "worker-failed" });
        expect(result.workerError).toContain("ENOENT");
      } finally {
        process.execPath = execPath;
      }
      expect(readdirSync(tmpRoot)).toEqual([]);
    });
  });

  it("HPW-21 임시 폴더를 만들지 못하면 자식을 띄우지 않고 보통 글로 바꾼다", async () => {
    const before = workers.length;
    const result = await extractor({ tmpRoot: path.join(folder(), "missing") })(params());
    expect(result).toMatchObject({ extractor: "plain", skipped: "worker-failed" });
    expect(result.workerError).toContain("ENOENT");
    expect(result.text).toContain("main article content");
    expect(workers.length).toBe(before);
  });

  describe.skipIf(isRoot)("임시 폴더를 지우지 못할 때", () => {
    /** 자식이 뜨면 `tmpRoot` 를 잠가 그 안의 폴더를 지울 수 없게 한다. */
    const locked = (options: Parameters<typeof createPageExtractor>[0] = {}) => {
      const tmpRoot = folder();
      const extract = createPageExtractor({
        ...options,
        tmpRoot,
        onStart: (child) => {
          onStart(child);
          chmodSync(tmpRoot, 0o555);
        },
      });
      return { tmpRoot, extract };
    };

    it("HPW-22 결과는 그대로이고 경고가 한 번 남는다", async () => {
      const { tmpRoot, extract } = locked();
      const logger = makeLogger();
      expect((await extract(params({ logger }))).extractor).toBe("readability");
      const [left] = readdirSync(tmpRoot);
      expect(logger.warn.mock.calls).toEqual([[CLEANUP_FAILED, { path: path.join(tmpRoot, left!), error: expect.stringContaining("EACCES") }]]);
      await allExited();
    }, 60_000);

    it("HPW-23 로거가 없어도 던지지 않는다", async () => {
      expect((await locked().extract(params())).extractor).toBe("readability");
      await allExited();
    }, 60_000);

    it("HPW-23 취소는 지우기 오류가 아니라 그 이유로 던진다", async () => {
      const timer = new FakeAwakeTimer();
      const controller = new AbortController();
      const reason = new Error("stop");
      const running = locked({ timer }).extract(params({ html: SLOW.nestedText, signal: controller.signal }));
      await readyThen(timer);
      controller.abort(reason);
      await expect(running).rejects.toBe(reason);
      await allExited();
    }, 60_000);
  });

  it("HPW-24 로거는 자식에게 보내는 job 에 들어가지 않는다", async () => {
    const sent: unknown[] = [];
    const extract = createPageExtractor({
      onStart: (child) => {
        onStart(child);
        const send = child.send.bind(child);
        vi.spyOn(child, "send").mockImplementation((message) => {
          sent.push(message);
          return send(message);
        });
      },
    });
    expect((await extract(params({ logger: makeLogger() }))).extractor).toBe("readability");
    expect(sent.length).toBeGreaterThan(0);
    for (const job of sent) expect(job).not.toHaveProperty("logger");
    await allExited();
  }, 60_000);
});

/** 자식의 오류 출력에서 끝난 까닭을 읽는다 (T-2227). 설계 20261224_page-extractor-heap-limit §5. */
describe("ChildErrorOutput", () => {
  const OOM = "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory";
  const GC = "\n<--- Last few GCs --->\n\n[1:0x7f] 736 ms: Mark-Compact 63.9 (81.8) -> 59.5 (78.8) MB\n\n<--- JS stacktrace --->\n\n";
  const FRAMES = Array.from(
    { length: 80 },
    (_, i) => `${String(i + 1)}: 0x10b598e73 v8::internal::Heap::CollectGarbage(v8::internal::AllocationSpace) [/opt/hostedtoolcache/node/22.21.1/x64/bin/node]\n`,
  );
  const STACK = `----- Native stack trace -----\n\n${FRAMES.join("")}`;
  const REPORT = `${GC}${OOM}\n${STACK}`;
  const OUT_OF_MEMORY = { skipped: "out-of-memory", workerError: `the process ended with signal SIGABRT: ${OOM}` };

  const read = (chunks: readonly string[], code: number | null, signal: NodeJS.Signals | null) => {
    const output = new ChildErrorOutput();
    for (const chunk of chunks) output.add(chunk);
    return output.ended(code, signal);
  };

  it("HPW-11 FATAL 줄 뒤의 스택이 아무리 길어도 out-of-memory 다", () => {
    expect(STACK.length).toBeGreaterThan(10_000);
    expect(read([REPORT], null, "SIGABRT")).toEqual(OUT_OF_MEMORY);
    expect(read([`${GC}${OOM}\n`, ...FRAMES], null, "SIGABRT")).toEqual(OUT_OF_MEMORY);
  });

  it("HPW-12 어디서 나뉘어 와도 한 번에 온 것과 같다", () => {
    for (let at = GC.length; at <= GC.length + OOM.length + 1; at++) {
      expect(read([REPORT.slice(0, at), REPORT.slice(at)], null, "SIGABRT"), `나눈 자리 ${String(at)}`).toEqual(OUT_OF_MEMORY);
    }
    expect(read(REPORT.match(/[^]{1,7}/g) ?? [], null, "SIGABRT")).toEqual(OUT_OF_MEMORY);
  });

  it("HPW-13 줄바꿈 없이 끝난 FATAL 줄도 읽는다", () => {
    expect(read([OOM], null, "SIGABRT")).toEqual(OUT_OF_MEMORY);
    expect(read([OOM.slice(0, 30), OOM.slice(30)], null, "SIGABRT")).toEqual(OUT_OF_MEMORY);
  });

  it.each([
    ["짧은", "throw new Error('boom');"],
    ["긴", "x".repeat(10_000)],
  ])("HPW-14 던진 오류는 worker-failed 와 그 줄이다 — %s 소스 줄", (_name, source) => {
    const report = `file:///app/extract-worker.js:1\n${source}\n      ^\n\nError: boom\n    at file:///app/extract-worker.js:1:7\n\nNode.js v22.21.1\n`;
    expect(read([report], 1, null)).toEqual({ skipped: "worker-failed", workerError: "the process ended with code 1: Error: boom" });
  });

  it("HPW-15 메모리 초과가 아닌 끝은 worker-failed 다", () => {
    expect(read([], null, "SIGKILL")).toEqual({ skipped: "worker-failed", workerError: "the process ended with signal SIGKILL" });
    expect(read([], null, "SIGABRT")).toEqual({ skipped: "worker-failed", workerError: "the process ended with signal SIGABRT" });
    const fatal = "FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal";
    expect(read([`${fatal}\n${STACK}`], null, "SIGABRT")).toEqual({
      skipped: "worker-failed",
      workerError: `the process ended with signal SIGABRT: ${fatal}`,
    });
    expect(read(["first\nlast words\n"], 1, null)).toEqual({ skipped: "worker-failed", workerError: "the process ended with code 1: last words" });
  });

  it.each([
    ["줄바꿈 없는", ""],
    ["줄바꿈 있는", "\n"],
  ])("HPW-16 긴 출력을 다 쥐지 않는다 — %s 글", (_name, end) => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    setFlagsFromString("--no-expose-gc");
    const output = new ChildErrorOutput();
    collect();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 64; i++) output.add(`${String(i).padStart(16, "0").repeat(65_536)}${end}`);
    collect();
    const grown = process.memoryUsage().heapUsed - before;
    expect(output.ended(1, null).skipped).toBe("worker-failed");
    expect(grown).toBeLessThan(8 * 1024 * 1024);
  });
});
