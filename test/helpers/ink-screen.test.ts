/** 화면을 읽는 법의 계약 — 모드 코드만 있는 조각은 화면이 아니고, 나머지는 쓴 그대로다. */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { lastScreen } from "./ink-screen.js";

const ESC = "\u001B";

function terminal() {
  const stdout = new PassThrough();
  return { stdout, read: lastScreen(stdout) };
}

describe("lastScreen", () => {
  it("T1 화면을 쓰기 전에는 빈 글이다 — 모드 코드만 썼어도", () => {
    const { stdout, read } = terminal();
    expect(read()).toBe("");
    stdout.write(`${ESC}[?2004h`);
    expect(read()).toBe("");
  });

  it.each([
    ["붙여넣기 모드 켜기", `${ESC}[?2004h`],
    ["붙여넣기 모드 끄기", `${ESC}[?2004l`],
    ["커서 숨기기", `${ESC}[?25l`],
    ["여러 코드를 이은 한 조각", `${ESC}[?25h${ESC}[?1004;2004l`],
  ])("T2 화면 뒤에 모드 코드만 따로 쓰면 앞 화면이 남는다 — %s", (_name, codes) => {
    const { stdout, read } = terminal();
    stdout.write("화면");
    stdout.write(codes);
    expect(read()).toBe("화면");
  });

  it("T3 모드 코드와 글자가 한 조각이면 그 조각 전체가 화면이다", () => {
    const { stdout, read } = terminal();
    stdout.write("앞 화면");
    stdout.write(`${ESC}[?2004h화면`);
    expect(read()).toBe(`${ESC}[?2004h화면`);
  });

  it.each([
    ["색이 든 글", `${ESC}[31m빨강${ESC}[39m`],
    ["색 코드만", `${ESC}[31m`],
    ["지우기만", `${ESC}[2K`],
    ["줄바꿈만", "\n"],
  ])("T4 벗기지도 거르지도 않는다 — %s", (_name, written) => {
    const { stdout, read } = terminal();
    stdout.write("앞 화면");
    stdout.write(written);
    expect(read()).toBe(written);
  });

  it("T5 여러 번 쓰면 마지막 화면이고, Buffer 로 써도 글로 읽는다", () => {
    const { stdout, read } = terminal();
    stdout.write("화면 A");
    stdout.write(Buffer.from("화면 B"));
    expect(read()).toBe("화면 B");
  });
});
