import { afterEach, describe, expect, it } from "vitest";
import {
  CONNECT_NOTICES_ENV,
  createConnectNoticesFallback,
  takeConnectNotices,
  withConnectNotices,
} from "../../../src/entrypoints/cli/connect-notices.js";
import type { ChatConnectNotice } from "../../../src/contracts/channels/chat-connect-notices.js";

const NOTICES: ChatConnectNotice[] = [
  { text: "Gateway 연결됨 (세션 모드)", severity: "info" },
  { text: "⚠ telegram 폴링을 다시 연결하는 중입니다 — 로그를 확인하세요: /l/gateway.log", severity: "warning" },
];

describe("T-1846 CLI 자식에 넘기는 접속 줄 (env)", () => {
  it("T-1846 CN-3 빈 목록이면 env 를 그대로 돌려주고 키를 만들지 않는다", () => {
    const env = { PATH: "/p" };
    expect(withConnectNotices(env, [])).toBe(env);
    expect(CONNECT_NOTICES_ENV in withConnectNotices(env, [])).toBe(false);
  });

  it("T-1846 CN-4 넘긴 목록을 그대로 읽고, 읽은 뒤 키를 지운다 — 원래 env 는 건드리지 않는다", () => {
    const base = { PATH: "/p" };
    const child = withConnectNotices(base, NOTICES);
    expect(CONNECT_NOTICES_ENV in base).toBe(false);
    const warnings: string[] = [];
    expect(takeConnectNotices(child, (m) => warnings.push(m))).toEqual(NOTICES);
    expect(CONNECT_NOTICES_ENV in child).toBe(false);
    expect(child.PATH).toBe("/p");
    expect(warnings).toEqual([]);
    // 두 번째로 읽으면 없다.
    expect(takeConnectNotices(child, (m) => warnings.push(m))).toEqual([]);
  });

  it("T-1846 CN-5·CN-6 JSON 이 아니거나 모양이 틀리면 빈 목록과 경고 한 번(env 이름 포함), 던지지 않는다 — 키도 지운다", () => {
    for (const raw of ["[{", JSON.stringify([{ text: "x", severity: "loud" }]), JSON.stringify({ text: "x" })]) {
      const env: Record<string, string | undefined> = { [CONNECT_NOTICES_ENV]: raw };
      const warnings: string[] = [];
      expect(takeConnectNotices(env, (m) => warnings.push(m))).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(CONNECT_NOTICES_ENV);
      expect(CONNECT_NOTICES_ENV in env).toBe(false);
    }
  });

  it("T-1846 CN-7 키가 없거나 빈 문자열이면 빈 목록, 경고 없음", () => {
    const warnings: string[] = [];
    expect(takeConnectNotices({}, (m) => warnings.push(m))).toEqual([]);
    expect(takeConnectNotices({ [CONNECT_NOTICES_ENV]: "" }, (m) => warnings.push(m))).toEqual([]);
    expect(warnings).toEqual([]);
  });

  describe("T-1846 CN-17 process.env 에서 읽으면 그 뒤 키가 남지 않는다 (손자 프로세스로 새지 않음)", () => {
    afterEach(() => {
      delete process.env[CONNECT_NOTICES_ENV];
    });
    it("T-1846 CN-17 process.env 를 넘겨 읽은 뒤 process.env 에 키가 없다", () => {
      process.env[CONNECT_NOTICES_ENV] = JSON.stringify(NOTICES);
      expect(takeConnectNotices(process.env, () => undefined)).toEqual(NOTICES);
      expect(process.env[CONNECT_NOTICES_ENV]).toBeUndefined();
    });
  });
});

describe("T-1849 화면이 그리지 못한 접속 줄의 stderr 사본", () => {
  const capture = () => {
    const writes: string[] = [];
    return { writes, write: (text: string) => void writes.push(text) };
  };

  it("T-1849 CN-19 printIfNotDrawn 은 넘긴 순서로 줄마다 \\n — 두 번 불러도 한 번만 쓴다", () => {
    const out = capture();
    const fallback = createConnectNoticesFallback(NOTICES, out.write);
    fallback.printIfNotDrawn();
    fallback.printIfNotDrawn();
    expect(out.writes.join("")).toBe(`${NOTICES[0]!.text}\n${NOTICES[1]!.text}\n`);
    expect(out.writes).toHaveLength(1);
  });

  it("T-1849 CN-20 printed: true 줄(이미 stderr 에 찍힌 첫 프로젝트 줄)은 건너뛴다 — 전부 printed 면 쓰지 않는다", () => {
    const first: ChatConnectNotice = { text: "⚠ 첫 프로젝트 줄", severity: "warning", printed: true };
    const out = capture();
    createConnectNoticesFallback([first, ...NOTICES], out.write).printIfNotDrawn();
    expect(out.writes.join("")).toBe(`${NOTICES[0]!.text}\n${NOTICES[1]!.text}\n`);
    const none = capture();
    createConnectNoticesFallback([first], none.write).printIfNotDrawn();
    expect(none.writes).toEqual([]);
  });

  it("T-1849 CN-21 화면이 그린 뒤(drawn)·빈 목록이면 쓰지 않는다", () => {
    const out = capture();
    const fallback = createConnectNoticesFallback(NOTICES, out.write);
    fallback.drawn();
    fallback.printIfNotDrawn();
    createConnectNoticesFallback([], out.write).printIfNotDrawn();
    expect(out.writes).toEqual([]);
  });
});
