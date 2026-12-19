import { describe, it, expect } from "vitest";
import {
  BLOCK_MARKER_MAX_CHARS,
  BLOCK_NOTICE,
  EMPTY_PAGE_NOTICE,
  detectBlockByStatus,
  detectBlockInErrorMessage,
  detectBlockInText,
  isEmptyPage,
  judgeOpenPage,
  withBlockNotice,
  withEmptyPageNotice,
  type OpenPage,
} from "../../../../src/adapters/tools/web/block-detect.js";

describe("block-detect", () => {
  it("403·429는 차단, 그 외 상태는 아니다", () => {
    expect(detectBlockByStatus(403)).toEqual({ signal: "http-403" });
    expect(detectBlockByStatus(429)).toEqual({ signal: "http-429" });
    for (const s of [200, 404, 500, undefined]) expect(detectBlockByStatus(s)).toBeUndefined();
  });

  it("에러 메시지의 (403)/(429)를 찾는다", () => {
    expect(detectBlockInErrorMessage("Web fetch failed (429): Too Many Requests")).toEqual({ signal: "http-429" });
    expect(detectBlockInErrorMessage("Web fetch failed (404): Not Found")).toBeUndefined();
  });

  it("짧은 본문의 차단 표지를 신호 이름과 함께 잡는다", () => {
    expect(detectBlockInText('{"result":"ncaptcha-all-search-no-result"}')).toEqual({ signal: "ncaptcha" });
    expect(detectBlockInText("<title>Just a moment...</title>")).toEqual({ signal: "just-a-moment" });
    expect(detectBlockInText("Access Denied")).toEqual({ signal: "access-denied" });
    expect(detectBlockInText("Please solve this reCAPTCHA")).toEqual({ signal: "recaptcha" });
  });

  it("긴 정상 문서가 captcha를 언급해도 오탐하지 않는다", () => {
    const long = `CAPTCHA 이야기. ${"본문 ".repeat(BLOCK_MARKER_MAX_CHARS)}`;
    expect(detectBlockInText(long)).toBeUndefined();
  });

  // T-1477: 빈 본문은 차단이 아니다 — 차단 판정에서 빠지고 isEmptyPage 가 따로 본다.
  it("T-1477 B1 비어 있거나 공백뿐이면 차단 신호가 아니다", () => {
    expect(detectBlockInText("")).toBeUndefined();
    expect(detectBlockInText("  \n ")).toBeUndefined();
  });

  it("T-1477 B2 isEmptyPage 는 빈 본문·공백뿐일 때만 참", () => {
    expect(isEmptyPage("")).toBe(true);
    expect(isEmptyPage("  \n\t ")).toBe(true);
    expect(isEmptyPage("주변 더보기")).toBe(false);
    expect(isEmptyPage("Hello world")).toBe(false);
  });

  it("T-1477 B3 withEmptyPageNotice 는 기존 필드를 보존하고 notice 만 붙인다 — 차단 표식 없음", () => {
    const base = { url: "https://example.com", text: "", status: 200 };
    const result = withEmptyPageNotice(base);
    expect(result).toEqual({ ...base, notice: EMPTY_PAGE_NOTICE });
    expect(result).not.toHaveProperty("blocked");
    expect(result).not.toHaveProperty("blockSignal");
  });

  it("T-1477 B4 빈 페이지 안내는 차단 안내와 다르고 브라우저를 말한다", () => {
    expect(EMPTY_PAGE_NOTICE).not.toBe(BLOCK_NOTICE);
    expect(EMPTY_PAGE_NOTICE.length).toBeGreaterThan(0);
    expect(EMPTY_PAGE_NOTICE).toMatch(/browser/);
    expect(EMPTY_PAGE_NOTICE).not.toMatch(/\bblocked\b/);
    expect(EMPTY_PAGE_NOTICE).not.toContain("{{");
  });

  it("withBlockNotice는 기존 필드를 보존하고 표식을 덧붙인다 — 신호가 없으면 그대로", () => {
    const base = { text: "x", status: 200 };
    expect(withBlockNotice(base, undefined)).toBe(base);
    expect(withBlockNotice(base, { signal: "captcha" })).toEqual({
      ...base,
      blocked: true,
      blockSignal: "captcha",
      notice: BLOCK_NOTICE,
    });
  });
});

describe("judgeOpenPage (T-2007)", () => {
  const judge = (over: Partial<OpenPage> = {}) => judgeOpenPage({ text: "Forbidden", loggedIn: false, elements: [], ...over });
  const refused = (status: 403 | 429) => ({ kind: "refused", signal: `http-${String(status)}`, status });

  it("J1 표지 글 없는 403·429 는 상태로 안 차단이다", () => {
    expect(judge({ status: 403 })).toEqual(refused(403));
    expect(judge({ status: 429 })).toEqual(refused(429));
  });

  it("J2 로봇 확인 표지는 상태와 창에 상관없이 표지 이름으로 잡는다", () => {
    for (const status of [200, 401, 403, 429, undefined]) {
      for (const loggedIn of [false, true]) {
        expect(judge({ status, loggedIn, text: "solve the recaptcha" })).toEqual({ kind: "bot-check", signal: "recaptcha" });
        expect(judge({ status, loggedIn, title: "Just a moment...", text: "" })).toEqual({ kind: "bot-check", signal: "just-a-moment" });
      }
    }
  });

  it("J3 로그인한 창의 403 은 차단이라고 하지 않는다", () => {
    expect(judge({ status: 403, loggedIn: true })).toEqual({ kind: "unclear", status: 403 });
  });

  it.each([
    { kind: "input:password" },
    ...["https://a.com/login", "https://a.com/user/login.php", "https://login.a.com/", "https://a.com/log-in", "https://a.com/log_in",
      "https://a.com/signin", "https://a.com/sign-in", "https://a.com/sign_in", "https://a.com/LOGIN"].map((href) => ({ kind: "link", href })),
  ])("J4 로그인 흔적이 있는 403 은 차단이라고 하지 않는다 — %o", (element) => {
    expect(judge({ status: 403, elements: [element] })).toEqual({ kind: "unclear", status: 403 });
  });

  it.each([
    { kind: "input:text" },
    { kind: "button", label: "로그인" },
    { kind: "link" },
    ...["https://a.com/blogin", "https://a.com/loginov", "https://a.com/about?next=/login", "not an address"].map((href) => ({ kind: "link", href })),
  ])("J5 로그인 흔적이 아닌 요소는 403 을 바꾸지 않는다 — %o", (element) => {
    expect(judge({ status: 403, elements: [element] })).toEqual(refused(403));
  });

  it("J6 본문 전체가 5,000자를 넘으면, 잘라 받았어도 정상 본문이다", () => {
    const text = "captcha access denied ".padEnd(BLOCK_MARKER_MAX_CHARS + 1, "x");
    for (const status of [403, 429, 401]) {
      expect(judge({ status, text })).toBeUndefined();
      expect(judge({ status, text: "x", textLength: BLOCK_MARKER_MAX_CHARS + 1 })).toBeUndefined();
    }
  });

  it("J7 401 은 어느 창에서든 차단이라고 하지 않는다", () => {
    for (const loggedIn of [false, true]) expect(judge({ status: 401, loggedIn })).toEqual({ kind: "unclear", status: 401 });
  });

  it("J8 429 는 로그인한 창·로그인 칸이 있어도 차단이다", () => {
    expect(judge({ status: 429, loggedIn: true })).toEqual(refused(429));
    expect(judge({ status: 429, elements: [{ kind: "input:password" }] })).toEqual(refused(429));
  });

  it("J9 그 밖의 상태와 상태 없음은 짧거나 비어 있어도 판정이 없다", () => {
    for (const status of [200, 404, 500, undefined]) for (const text of ["Not Found", ""]) expect(judge({ status, text })).toBeUndefined();
  });

  it("J10 길이는 제목을 뺀, 공백을 뗀 본문으로 잰다 — 정확히 5,000자는 짧은 글이다", () => {
    const limit = "x".repeat(BLOCK_MARKER_MAX_CHARS);
    expect(judge({ status: 403, text: limit })).toEqual(refused(403));
    expect(judge({ status: 403, text: limit.slice(10), title: "t".repeat(100) })).toEqual(refused(403));
    expect(judge({ status: 403, text: `  \n${limit}\n  ` })).toEqual(refused(403));
  });

  it("J11·J12 거절한 화면의 Access Denied 는 로봇 확인이 아니다 — 상태가 정한다", () => {
    const text = "Access Denied";
    expect(judge({ status: 403, text })).toEqual(refused(403));
    expect(judge({ status: 429, text })).toEqual(refused(429));
    expect(judge({ status: 403, text, loggedIn: true })).toEqual({ kind: "unclear", status: 403 });
    expect(judge({ status: 403, text, elements: [{ kind: "input:password" }] })).toEqual({ kind: "unclear", status: 403 });
    expect(judge({ status: 401, text })).toEqual({ kind: "unclear", status: 401 });
  });

  it("J13 T-2015 거절하지 않은 화면의 Access Denied 도 로봇 확인이 아니다 — 말로만 거절한 화면이다", () => {
    for (const status of [200, 404, 500, undefined]) expect(judge({ status, text: "Access Denied" })).toEqual({ kind: "denied-in-words" });
  });

  it("J14 Access Denied 와 로봇 확인 표지가 함께 있으면 로봇 확인이다", () => {
    expect(judge({ status: 403, loggedIn: true, text: "Access Denied — solve the recaptcha" })).toEqual({ kind: "bot-check", signal: "recaptcha" });
    expect(judge({ status: 403, text: "Access Denied. Just a moment" })).toMatchObject({ kind: "bot-check" });
  });
});
