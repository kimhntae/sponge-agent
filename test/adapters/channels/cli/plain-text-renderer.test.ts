import { afterEach, describe, expect, it, vi } from "vitest";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { createCliRenderer } from "../../../../src/adapters/channels/cli/ink-renderer.js";
import { PlainTextRenderer } from "../../../../src/adapters/channels/cli/plain-text-renderer.js";

const originalIsTTY = process.stdout.isTTY;

afterEach(() => {
  Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true });
  vi.restoreAllMocks();
});

function capture() {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  return () => out.join("");
}

const SEP = cliText("ko").repl.attemptRestart;

describe("PlainTextRenderer — failover 로 다음 시도가 시작될 때 (T-1288)", () => {
  it("P-01 restart 가 없으면 chunk 를 그대로 잇는다", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onChunk("A", "A");
    r.onChunk("B", "AB");
    expect(read()).toBe("AB");
  });

  it("P-02 앞 시도가 글을 쓴 뒤 restart 면 줄바꿈과 구분 한 줄을 낸다", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onChunk("A", "A");
    r.onAttemptRestart("r1");
    r.onChunk("B", "B");
    expect(read()).toBe(`A\n${SEP}\nB`);
  });

  it("P-03 앞 시도가 아무것도 쓰지 않았으면 아무것도 내지 않는다", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onAttemptRestart("r1");
    r.onChunk("B", "B");
    expect(read()).toBe("B");
  });

  it("P-04 빈 delta 는 쓴 것으로 치지 않는다", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onChunk("", "");
    r.onAttemptRestart("r1");
    r.onChunk("B", "B");
    expect(read()).toBe("B");
  });

  it("P-05 restart 두 번, 사이에 글이 있으면 구분 줄도 두 번", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onChunk("A", "A");
    r.onAttemptRestart("r1");
    r.onChunk("B", "B");
    r.onAttemptRestart("r1");
    r.onChunk("C", "C");
    expect(read()).toBe(`A\n${SEP}\nB\n${SEP}\nC`);
  });

  it("P-06 restart 가 연속이면 두 번째는 아무것도 내지 않는다", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onChunk("A", "A");
    r.onAttemptRestart("r1");
    r.onAttemptRestart("r1");
    r.onChunk("C", "C");
    expect(read()).toBe(`A\n${SEP}\nC`);
  });

  it("P-06b 새 run 이 시작되면 쓴 여부가 초기화된다", () => {
    const read = capture();
    const r = new PlainTextRenderer(cliText("ko"));
    r.onRunStart("r1");
    r.onChunk("A", "A");
    r.onRunEnd("r1", "completed");
    r.onRunStart("r2");
    r.onAttemptRestart("r2");
    r.onChunk("B", "B");
    expect(read()).toBe("A\nB");
  });

  it("P-07 구분 문구는 확정된 ko·en 문구다", () => {
    expect(cliText("ko").repl.attemptRestart).toBe("다음 모델로 다시 답합니다");
    expect(cliText("en").repl.attemptRestart).toBe("Answering again with the next model");
  });

  it("P-08 createCliRenderer 가 locale 의 문구를 주입한다", () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    for (const locale of ["ko", "en"] as const) {
      const out: string[] = [];
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
        out.push(String(chunk));
        return true;
      });
      const r = createCliRenderer({ locale } as Parameters<typeof createCliRenderer>[0]);
      r.onRunStart("r1");
      r.onChunk("A", "A");
      r.onAttemptRestart?.("r1");
      r.onChunk("B", "B");
      expect(out.join("")).toBe(`A\n${cliText(locale).repl.attemptRestart}\nB`);
      spy.mockRestore();
    }
  });
});
