import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { openLinePrompt } from "../../../src/entrypoints/sponge/line-prompt.js";

function streams(terminal?: boolean) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  return { input, output, prompt: openLinePrompt({ input, output, ...(terminal === undefined ? {} : { terminal }) }) };
}

describe("T-1903 openLinePrompt — 첫 프로젝트 질문의 줄 읽기", () => {
  it("T-1903 L1 정상 답은 그 줄 그대로", async () => {
    const t = streams();
    const answer = t.prompt.question("q? ");
    t.input.write("hello\n");
    await expect(answer).resolves.toBe("hello");
    t.prompt.close();
  });

  it("T-1903 L2 답 전에 입력이 끝나면(Ctrl+D) reject 가 아니라 null", async () => {
    const t = streams();
    const answer = t.prompt.question("q? ");
    t.input.end();
    await expect(answer).resolves.toBeNull();
  });

  it.each([["Ctrl+C", "\x03"], ["Ctrl+D", "\x04"]])("T-1903 L3 터미널 모드에서 %s 는 null", async (_name, key) => {
    const t = streams(true);
    const answer = t.prompt.question("q? ");
    t.input.write(key);
    await expect(answer).resolves.toBeNull();
  });

  it("T-1903 L3b 끝난 뒤의 질문도 null — 다시 묻지 않는다", async () => {
    const t = streams();
    t.input.end();
    await expect(t.prompt.question("q? ")).resolves.toBeNull();
    await expect(t.prompt.question("q2? ")).resolves.toBeNull();
  });

  it("T-1903 L4 답을 받은 뒤 close() 는 받은 답을 바꾸지 않는다", async () => {
    const t = streams();
    const answer = t.prompt.question("q? ");
    t.input.write("2\n");
    await expect(answer).resolves.toBe("2");
    expect(() => t.prompt.close()).not.toThrow();
  });

  it("T-1903 L6 입력이 끝난 것이 아닌 실패는 null 이 아니라 reject — 우리가 닫은 뒤의 질문", async () => {
    const t = streams();
    t.prompt.close();
    await expect(t.prompt.question("q? ")).rejects.toThrow();
  });

  it("T-1903 L5 close() 를 두 번 불러도, 입력이 끝난 뒤 불러도 던지지 않는다", () => {
    const a = streams();
    a.prompt.close();
    expect(() => a.prompt.close()).not.toThrow();
    const b = streams();
    b.input.end();
    expect(() => b.prompt.close()).not.toThrow();
  });
});
