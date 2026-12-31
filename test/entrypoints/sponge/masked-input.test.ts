/**
 * T-2445 — 가려진 입력은 안내를 쓰기 전에 raw 모드(화면 echo 꺼짐)여야 한다. 안내를 보고 바로 붙여 넣은 값이
 * 화면에 찍힐 틈이 없다.
 */
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readMaskedLine } from "../../../src/entrypoints/sponge/masked-input.js";

const PROMPT = "값을 붙여 넣으세요: ";

function terminal(onPrompt?: (input: PassThrough) => void) {
  const rawCalls: boolean[] = [];
  const writes: { text: string; raw: boolean }[] = [];
  const input = Object.assign(new PassThrough(), { setRawMode: (raw: boolean) => rawCalls.push(raw) });
  const output = new Writable({
    write(chunk, _encoding, done) {
      const text = String(chunk);
      writes.push({ text, raw: rawCalls.at(-1) ?? false });
      if (text === PROMPT) onPrompt?.(input);
      done();
    },
  });
  return {
    input,
    answer: readMaskedLine({ input, output }, PROMPT),
    rawCalls,
    writes,
    shown: () => writes.map((write) => write.text).join(""),
  };
}

describe("readMaskedLine (T-2445)", () => {
  it("U1 안내가 쓰이는 시점에 이미 raw 모드다", async () => {
    const { input, answer, writes } = terminal();
    input.write("\r");
    await answer;
    expect(writes[0]).toEqual({ text: PROMPT, raw: true });
  });

  it("U2 Enter 면 값을 돌려주고 raw 모드를 끄며, 값을 쓰지 않는다", async () => {
    const { input, answer, rawCalls, shown } = terminal();
    input.write("FAKE-SECRET-1\r");
    expect(await answer).toBe("FAKE-SECRET-1");
    expect(rawCalls.at(-1)).toBe(false);
    expect(shown()).toBe(`${PROMPT}\n`);
  });

  it.each([
    ["U3 Ctrl+C", "\u0003"],
    ["U4 Ctrl+D", "\u0004"],
  ])("%s 는 null 이고 raw 모드를 끈다", async (_name, key) => {
    const { input, answer, rawCalls, shown } = terminal();
    input.write("FAKE");
    input.write(key);
    expect(await answer).toBeNull();
    expect(rawCalls.at(-1)).toBe(false);
    expect(shown()).toBe(`${PROMPT}\n`);
  });

  it("U5 Enter 없이 입력이 끝나면 null 이고 raw 모드를 끈다", async () => {
    const { input, answer, rawCalls } = terminal();
    input.end("FAKE");
    expect(await answer).toBeNull();
    expect(rawCalls.at(-1)).toBe(false);
  });

  it("U6 안내가 쓰이는 동안 들어온 값도 빠짐없이 받는다", async () => {
    const { answer, shown } = terminal((input) => input.write("FAKE-SECRET-2\r"));
    expect(await answer).toBe("FAKE-SECRET-2");
    expect(shown()).toBe(`${PROMPT}\n`);
  });
});
