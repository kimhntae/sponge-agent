/** PDF 를 멈출 수 있는 자식 프로세스에서 읽는다 (T-2397, run 20261228_pdf-read §5 PR · T-2422 PR16). 실제 프로세스를 띄운다. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PdfPages, PdfReader, PdfReading, PdfRequest } from "../../../src/contracts/tools/pdf.js";
import { MAX_PDF_BYTES } from "../../../src/core/tools/pdf-pages.js";
import { createPdfReader, startPdfWorker } from "../../../src/platform/pdf/pdf-reader.js";
import { heavyContent, koreanLine, LOCKED, pagedSample, pdfSample, textLine, UNKNOWN_ENCRYPTION } from "../../helpers/pdf-sample.js";

type Options = NonNullable<Parameters<typeof createPdfReader>[0]>;
/** 띄운 자식을 기억하는 reader. */
function tracked(options: Options = {}): { read: PdfReader; children: ChildProcess[] } {
  const children: ChildProcess[] = [];
  const start = options.start ?? startPdfWorker;
  const read = createPdfReader({ ...options, start: () => { const child = start(); children.push(child); return child; } });
  return { read, children };
}
const request = (bytes: Uint8Array, over: Partial<PdfRequest> = {}): PdfRequest => ({
  bytes, from: 1, textOnly: false, signal: new AbortController().signal, ...over,
});
const read = (bytes: Uint8Array, over?: Partial<PdfRequest>): Promise<PdfReading> => createPdfReader()(request(bytes, over));
function pagesOf(reading: PdfReading): PdfPages {
  if (!reading.ok) throw new Error(`refused: ${reading.reason}`);
  return reading;
}
const sizeOf = (page: PdfPages["pages"][number]): { width: number; height: number } => {
  const png = Buffer.from(page.picture!.data, "base64");
  expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
};
const gone = (child: ChildProcess): boolean => {
  expect(child.pid).toBeDefined();
  try {
    process.kill(child.pid!, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};
/** 제품의 자식 대신 이 코드를 돌리는 자식. */
const scripted = (code: string) => (): ChildProcess =>
  spawn(process.execPath, ["-e", code], { cwd: "/", env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced" });

const heavy = pdfSample([{ content: textLine("light") }, { content: heavyContent("heavy") }, { content: textLine("after") }]);

describe("PDF 쪽 읽기", () => {
  it("PR1 쪽마다 글과 가로 1000px PNG", async () => {
    const { pageCount, pages } = pagesOf(await read(pagedSample(3)));
    expect(pageCount).toBe(3);
    expect(pages.map(({ number, text }) => [number, text.trim()])).toEqual([[1, "page 1"], [2, "page 2"], [3, "page 3"]]);
    for (const page of pages) expect(sizeOf(page).width).toBe(1000);
  }, 60_000);

  it("PR2 세로로 긴 쪽은 세로 2000px 에 맞춘다", async () => {
    const { pages } = pagesOf(await read(pdfSample([{ width: 300, height: 900 }, { width: 10, height: 14_400 }, { width: 14_400, height: 10 }])));
    const [tall, thin, wide] = pages.map(sizeOf);
    expect(tall!.height).toBe(2000);
    expect(thin!.height).toBe(2000);
    expect(thin!.width).toBeGreaterThanOrEqual(1);
    expect(wide!.width).toBe(1000);
  }, 60_000);

  it("PR16 그림의 width·height 는 그린 PNG 의 크기다", async () => {
    const sizes = [{}, { width: 300, height: 900 }, { width: 10, height: 14_400 }, { width: 14_400, height: 10 }];
    const { pages } = pagesOf(await read(pdfSample(sizes)));
    expect(pages).toHaveLength(4);
    for (const page of pages) expect({ width: page.picture!.width, height: page.picture!.height }).toEqual(sizeOf(page));
  }, 60_000);

  it("PR3 폰트가 들어 있지 않은 한글도 글로는 나온다", async () => {
    const { pages } = pagesOf(await read(pdfSample([{ content: koreanLine("합계 삼백이십원") }])));
    expect(pages[0]!.text).toContain("합계 삼백이십원");
  }, 60_000);

  it("PR4 범위가 문서를 넘으면 — 시작이 밖이면 outside, 끝이 밖이면 마지막 쪽까지", async () => {
    const bytes = pagedSample(3);
    const [outside, clipped] = await Promise.all([read(bytes, { from: 4 }), read(bytes, { from: 2, to: 9 })]);
    expect(outside).toEqual({ ok: false, reason: "outside", pageCount: 3 });
    expect(pagesOf(clipped).pages.map(({ number }) => number)).toEqual([2, 3]);
  }, 60_000);

  it("PR5 한 번에 10쪽, 글만이면 20쪽이고 그림이 없다", async () => {
    const bytes = pagedSample(25);
    const [both, textOnly] = (await Promise.all([read(bytes), read(bytes, { textOnly: true })])).map(pagesOf);
    expect(both!.pages).toHaveLength(10);
    expect(both!.pages.every(({ picture }) => picture !== undefined)).toBe(true);
    expect(textOnly!.pages).toHaveLength(20);
    expect(textOnly!.pages.some(({ picture }) => picture !== undefined)).toBe(false);
  }, 60_000);

  it("PR6 그림 합계를 넘길 쪽부터 싣지 않고, 한 장이 5MB 를 넘으면 그 쪽만 글로 준다", async () => {
    const noise = (width: number, height: number) => ({ width, height, rgb: randomBytes(width * height * 3) });
    const mid = { content: textLine("mid"), pixels: noise(1000, 1200), width: 1000, height: 1200 };
    const large = { content: textLine("large"), pixels: noise(1000, 2000), width: 1000, height: 2000 };
    const [summed, single] = await Promise.all([read(pdfSample([mid, mid, mid, mid])), read(pdfSample([large, { content: textLine("next") }]))]);
    const kept = pagesOf(summed).pages;
    const bytes = kept.map(({ picture }) => Buffer.byteLength(picture!.data, "base64"));
    expect(kept).toHaveLength(Math.floor((10 * 1024 * 1024) / bytes[0]!));
    expect(kept.length).toBeLessThan(4);
    const [first, second] = pagesOf(single).pages;
    expect(first).toMatchObject({ number: 1, trouble: "picture-too-large" });
    expect(first!.text).toContain("large");
    expect(first!.picture).toBeUndefined();
    expect(second!.picture).toBeDefined();
  }, 60_000);

  it("PR7 너무 오래 걸리는 쪽은 글만 남고 거기서 끝나며, 그동안 이 프로세스는 멈추지 않는다", async () => {
    const { read: readTracked, children } = tracked({ limits: { pageMs: 3_000 } });
    let ticks = 0;
    const ticking = setInterval(() => (ticks += 1), 20);
    const reading = pagesOf(await readTracked(request(heavy)));
    clearInterval(ticking);
    expect(reading.pageCount).toBe(3);
    expect(reading.pages.map(({ number, trouble }) => [number, trouble])).toEqual([[1, undefined], [2, "too-slow"]]);
    expect(reading.pages[0]!.picture).toBeDefined();
    expect(reading.pages[1]!.text).toContain("heavy");
    expect(ticks).toBeGreaterThan(50);
    expect(children.every(gone)).toBe(true);
  }, 60_000);

  it("PR9 깨진 쪽만 damaged 이고 앞뒤는 온전하다", async () => {
    const { pages } = pagesOf(await read(pdfSample([{ content: textLine("one") }, { raw: "<</Type/Nothing>>" }, { content: textLine("three") }])));
    expect(pages.map(({ trouble }) => trouble)).toEqual([undefined, "damaged", undefined]);
    expect(pages[2]!.text).toContain("three");
  }, 60_000);

  it("PR15 줄바꿈은 \\n 이고 제어 문자는 없다", async () => {
    const { pages } = pagesOf(await read(pdfSample([{ content: `${textLine("up")}\n${textLine("a\\001b\\007c", 600)}` }]), { textOnly: true }));
    // eslint-disable-next-line no-control-regex
    expect(pages[0]!.text).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F\uFFFE\uFFFF]/);
    expect(pages[0]!.text.split("\n").length).toBeGreaterThan(1);
  }, 60_000);
});

describe("읽지 못하는 파일", () => {
  it("PR13 암호가 걸렸거나 모르는 암호 방식이면 locked", async () => {
    const [locked, unknown] = await Promise.all([LOCKED, UNKNOWN_ENCRYPTION].map((trailer) => read(pagedSample(1, { trailer }))));
    expect(locked).toEqual({ ok: false, reason: "locked" });
    expect(unknown).toEqual({ ok: false, reason: "locked" });
  }, 60_000);

  it("PR14 깨진 파일은 damaged, 한도를 넘으면 자식 없이 too-large", async () => {
    const { read: readTracked, children } = tracked();
    const [garbage, half] = await Promise.all([Buffer.from("%PDF-1.7\n\0garbage"), pagedSample(3).subarray(0, 400)].map((bytes) => read(bytes)));
    expect(garbage).toEqual({ ok: false, reason: "damaged" });
    expect(half).toEqual({ ok: false, reason: "damaged" });
    expect(await readTracked(request(new Uint8Array(MAX_PDF_BYTES + 1)))).toEqual({ ok: false, reason: "too-large" });
    expect(children).toHaveLength(0);
    expect(await readTracked(request(new Uint8Array(MAX_PDF_BYTES)))).toEqual({ ok: false, reason: "damaged" });
    expect(children.every(gone)).toBe(true);
  }, 60_000);

  it("PR8 여는 데서 멈추면 too-slow", async () => {
    const { read: readTracked, children } = tracked({ limits: { openMs: 200 }, start: scripted('process.send({kind:"ready"});setInterval(()=>{},1000)') });
    expect(await readTracked(request(pagedSample(1)))).toEqual({ ok: false, reason: "too-slow" });
    expect(children.every(gone)).toBe(true);
  }, 60_000);
});

describe("자식의 끝", () => {
  it("PR10 성공·거절 뒤에 자식이 남지 않는다", async () => {
    const { read: readTracked, children } = tracked();
    await Promise.all([pagedSample(1), Buffer.from("%PDF-\0")].map((bytes) => readTracked(request(bytes))));
    expect(children).toHaveLength(2);
    expect(children.every(gone)).toBe(true);
  }, 60_000);

  it("PR10 취소 — 부르기 전에는 띄우지 않고, 도는 중에는 이유 그대로 던지고 끝낸다", async () => {
    const reason = new Error("stop");
    const before = tracked();
    await expect(before.read(request(pagedSample(1), { signal: AbortSignal.abort(reason) }))).rejects.toBe(reason);
    expect(before.children).toHaveLength(0);

    const starting = tracked();
    const early = new AbortController();
    const running = starting.read(request(pagedSample(1), { signal: early.signal }));
    early.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect(starting.children.every(gone)).toBe(true);

    const drawing = tracked();
    const late = new AbortController();
    const reading = drawing.read(request(heavy, { signal: late.signal }));
    const seen = new Promise<void>((resolve) =>
      drawing.children[0]!.on("message", (message: { kind: string; number?: number }) => {
        if (message.kind === "text" && message.number === 2) resolve();
      }),
    );
    await seen;
    late.abort(reason);
    await expect(reading).rejects.toBe(reason);
    expect(drawing.children.every(gone)).toBe(true);
  }, 60_000);

  it.each([
    ["준비 전", 'console.error("Error: boom");process.exit(3)', /code 3: Error: boom/],
    [
      "1쪽 뒤",
      'process.on("message",()=>{process.send({kind:"opened",pageCount:2});process.send({kind:"text",number:1,text:"a",damaged:false,last:true},()=>process.exit(4))});process.send({kind:"ready"})',
      /code 4/,
    ],
  ])("PR11 %s에 죽으면 던진다", async (_when, code, message) => {
    await expect(tracked({ start: scripted(code) }).read(request(pagedSample(2)))).rejects.toThrow(message);
  }, 60_000);

  it("PR11 뜨지 못하거나 준비가 너무 길면 던진다", async () => {
    const missing = tracked({ start: () => spawn("/no/such/node", [], { cwd: "/", env: {}, stdio: ["ignore", "ignore", "pipe", "ipc"] }) });
    await expect(missing.read(request(pagedSample(1)))).rejects.toThrow("ENOENT");
    const silent = tracked({ limits: { startMs: 200 }, start: scripted("setInterval(()=>{},1000)") });
    await expect(silent.read(request(pagedSample(1)))).rejects.toThrow("did not start in time");
    expect(silent.children.every(gone)).toBe(true);
  }, 60_000);

  it("PR12 동시에 불러도 하나의 취소가 다른 하나를 건드리지 않는다", async () => {
    const { read: readTracked, children } = tracked();
    const controller = new AbortController();
    const cancelled = readTracked(request(heavy, { signal: controller.signal }));
    const kept = readTracked(request(pagedSample(2)));
    controller.abort(new Error("stop"));
    await expect(cancelled).rejects.toThrow("stop");
    expect(pagesOf(await kept).pages).toHaveLength(2);
    expect(children.every(gone)).toBe(true);
  }, 60_000);
});
