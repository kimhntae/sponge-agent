import { describe, expect, it, vi } from "vitest";
import { FIRST_MESSAGE_ENV, sendFirstMessage, withFirstMessage } from "../../../src/entrypoints/cli/first-message.js";

describe("T-1465 withFirstMessage — sponge chat 이 CLI 자식에게 넘기는 환경", () => {
  it("FK1 만든 프로젝트가 있으면 그 이름으로 렌더한 첫 실행 메시지가 env 에 실리고 나머지는 그대로다", () => {
    const render = vi.fn((name: string) => `kickoff:${name}`);
    const env = withFirstMessage({ env: { PATH: "/bin" }, project: "work", render, warn: vi.fn() });
    expect(env).toEqual({ PATH: "/bin", [FIRST_MESSAGE_ENV]: "kickoff:work" });
    expect(render).toHaveBeenCalledWith("work");
  });

  it("WM-01 첫 실행 메시지는 env 로만 전해진다 — 입력 env 는 바뀌지 않고 파일 쓰기 경로가 없다", () => {
    const input: Record<string, string | undefined> = { PATH: "/bin" };
    withFirstMessage({ env: input, project: "work", render: () => "x", warn: vi.fn() });
    expect(input).toEqual({ PATH: "/bin" });
  });

  it("FK3 만든 프로젝트가 없으면 렌더하지 않고 키도 없다", () => {
    const render = vi.fn(() => "x");
    const env = withFirstMessage({ env: { PATH: "/bin" }, project: null, render, warn: vi.fn() });
    expect(render).not.toHaveBeenCalled();
    expect(env).not.toHaveProperty(FIRST_MESSAGE_ENV);
  });

  it("FK4 렌더가 throw 하면 경고 한 줄과 키 없는 env — reject 하지 않는다", () => {
    const warn = vi.fn();
    const env = withFirstMessage({
      env: { PATH: "/bin" },
      project: "work",
      render: () => {
        throw new Error("no template");
      },
      warn,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[sponge] no template\n");
    expect(env).not.toHaveProperty(FIRST_MESSAGE_ENV);
  });
});

describe("T-1465 sendFirstMessage — CLI 가 화면이 뜬 뒤 한 번 보낸다", () => {
  it("FM1 값이 있으면 안내 한 줄 뒤 한 번 보낸다", () => {
    const calls: string[] = [];
    const env: Record<string, string | undefined> = { [FIRST_MESSAGE_ENV]: "hello" };
    const sent = sendFirstMessage({ env, drafting: "drafting…", show: (n) => calls.push(`show:${n}`), send: (m) => calls.push(`send:${m}`) });
    expect(sent).toBe(true);
    expect(calls).toEqual(["show:drafting…", "send:hello"]);
  });

  it("FM2 읽는 즉시 env 에서 지워 두 번째 읽기·자식 상속에서 보이지 않는다", () => {
    const env: Record<string, string | undefined> = { [FIRST_MESSAGE_ENV]: "hello" };
    const send = vi.fn();
    const deps = { env, drafting: "d", show: vi.fn(), send };
    sendFirstMessage(deps);
    expect(env[FIRST_MESSAGE_ENV]).toBeUndefined();
    expect(sendFirstMessage(deps)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([[undefined], [""], ["  "]])("FM3 값이 %j 이면 보내지도 안내하지도 않는다", (value) => {
    const show = vi.fn();
    const send = vi.fn();
    expect(sendFirstMessage({ env: { [FIRST_MESSAGE_ENV]: value }, drafting: "d", show, send })).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
