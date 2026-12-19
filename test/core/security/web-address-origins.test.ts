/** PM-33 기록에서 "웹 글을 읽었나"와 "누가 준 주소인가"를 읽기 (T-2040 §5 O1~O8). */
import { describe, expect, it } from "vitest";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import { emptyOrigins, foldOrigins, type WebAddressOrigins } from "../../../src/core/security/web-address-origins.js";

const EXTERNAL = new Set(["web_fetch", "web_search", "browser_open"]);
const user = (text: string, runId = "r1"): TranscriptEntryShape => ({ role: "user", text, runId });
const answer = (text: string, runId = "r1"): TranscriptEntryShape => ({ role: "assistant", text, runId });
const tool = (toolName: string, input: unknown, result: unknown): TranscriptEntryShape => ({ role: "tool", toolName, input, result, runId: "r1" });

function read(...entries: TranscriptEntryShape[]): WebAddressOrigins {
  const origins = emptyOrigins();
  for (const entry of entries) foldOrigins(origins, entry, (name) => EXTERNAL.has(name));
  return origins;
}
const B = "https://b.test/x";

describe("사용자·검색·스킬이 준 주소", () => {
  it("PM-33 O1·O2 검색 결과의 url 칸은 준 주소, 요약 글은 아니다", () => {
    const payload = { query: "q", results: [{ title: "t", url: B, description: "see https://c.test/y" }] };
    for (const result of [payload, JSON.stringify(payload), [{ type: "text", text: JSON.stringify(payload) }]]) {
      const { given } = read(tool("web_search", { query: "q" }, result));
      expect(given).toContain(B);
      expect(given).not.toContain("https://c.test/y");
    }
  });

  it("PM-33 O2 글로만 온 검색 결과(읽을 칸이 없음)의 주소는 준 주소가 아니다", () => {
    expect(read(tool("web_search", {}, `results: ${B}`)).given.size).toBe(0);
  });

  it("PM-33 O3 검색 결과 주소에 값이나 경로를 덧붙이면 다른 주소다", () => {
    const { given } = read(tool("web_search", {}, { results: [{ url: B }] }));
    expect(given).not.toContain(`${B}?q=v`);
    expect(given).not.toContain(`${B}/v`);
  });

  it("PM-33 O4 스킬 본문의 주소는 준 주소다", () => {
    expect(read(tool("skill_view", { name: "s" }, `# s\n${B} 를 연다`)).given).toContain(B);
  });

  it.each([
    ["파일", tool("read_file", { path: "a.md" }, B)],
    ["셸 결과", tool("bash", { command: "cat a.md" }, B)],
    ["브라우저 결과", tool("browser_open", { url: "https://a.test/" }, B)],
    ["읽은 페이지", tool("web_fetch", { url: "https://a.test/" }, { text: B })],
    ["기록 다시 읽기", tool("tool_output", { ref: "r1#1" }, B)],
    ["모델의 글", answer(B)],
  ])("PM-33 O5 %s 에만 있는 주소는 준 주소가 아니다", (_what, entry) => {
    expect(read(user("안녕"), entry).given.size).toBe(0);
  });

  it.each([["압축 씨앗", "compact-1"], ["chat.inject", "gateway-inject-1"]])("PM-33 O6 %s 줄은 사용자가 친 말이 아니다", (_what, runId) => {
    expect(read(user(B, runId)).given.size).toBe(0);
  });
});

describe("웹 글을 읽었나", () => {
  it.each([
    ["web_fetch 결과", tool("web_fetch", {}, { text: "x" })],
    ["web_search 결과", tool("web_search", {}, { results: [] })],
    ["실패한 web_fetch(오류 본문도 남의 글)", tool("web_fetch", {}, { error: "Web fetch failed (404): …" })],
    ["주소가 든 파일", tool("read_file", { path: "saved.md" }, `본문 ${B}`)],
    ["스킴 없는 주소가 든 파일", tool("read_file", { path: "saved.md" }, "본문 b.test/x 참고")],
    ["주소가 든 셸 결과", tool("bash", { command: "cat saved.md" }, B)],
    ["주소가 적힌 셸 명령", tool("bash", { command: `curl ${B}` }, "x")],
    ["들어온 예약 결과", answer("x", "cron-result-1")],
    ["들어온 알림", answer("x", "oob-record-1")],
  ])("PM-33 O8 %s 는 읽은 것이다", (_what, entry) => {
    expect(read(entry).readWeb).toBe(true);
  });

  it.each([
    ["사용자 말과 그 답", [user(B), answer("네")]],
    ["주소가 없는 셸 결과", [tool("bash", { command: "ls" }, "src/a.ts memory.md v1.2.3")]],
    ["주소가 없는 파일", [tool("read_file", {}, "- 짧은 답을 좋아한다. notes/a.md 참고")]],
    ["스킬에 적힌 주소", [tool("skill_view", { name: "s" }, B)]],
    ["압축 씨앗 한 쌍", [user("seed", "compact-1"), answer("요약", "compact-1")]],
    ["스킬 승인 기록", [answer("승인함", "skill-approved-1")]],
  ])("PM-33 P6 %s 는 읽은 것이 아니다", (_what, entries) => {
    expect(read(...entries).readWeb).toBe(false);
  });

  it("PM-33 같은 줄을 두 번 접어도 같다", () => {
    const entries = [user("https://a.test/"), tool("web_fetch", {}, { text: B }), answer("끝")];
    expect(read(...entries, ...entries)).toEqual(read(...entries));
  });
});
