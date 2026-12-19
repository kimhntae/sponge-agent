import { describe, it, expect } from "vitest";
import { decodeEntities, extractHtml, htmlToPlainText, clipToMaxChars } from "../../../../src/adapters/tools/web/fetch-utils.js";

describe("텍스트 자르기", () => {
  it("한계 이하 시 전체 텍스트 반환", () => {
    expect(clipToMaxChars("hello world", 100)).toEqual({ text: "hello world", truncated: false });
  });

  it("maxChars에서 잘라냄", () => {
    expect(clipToMaxChars("abcdefghij", 5)).toEqual({ text: "abcde", truncated: true });
  });

  it("빈 입력 → 빈 문자열 반환", () => {
    expect(clipToMaxChars("", 100)).toEqual({ text: "", truncated: false });
  });
});

describe("htmlToPlainText — DOM 없이 태그 걷어내기", () => {
  it("script/style 내용은 버리고 블록 경계는 줄바꿈으로", () => {
    expect(htmlToPlainText("<script>alert(1)</script><p>one</p><p>two &amp; three</p>")).toBe("one\ntwo & three");
  });

  it("태그 없는 일반 텍스트는 그대로", () => {
    expect(htmlToPlainText("just plain text")).toBe("just plain text");
  });

  it.each(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "br"])("C7 닫는 </%s> 는 줄바꿈 하나", (tag) => {
    expect(htmlToPlainText(`a</${tag}>b`)).toBe("a\nb");
  });

  it.each(["a<br>b", "a<br/>b", "a<br />b", "a</br>b"])("C8 br 계열 %j → 줄바꿈", (html) => {
    expect(htmlToPlainText(html)).toBe("a\nb");
  });

  it("C9 태그 이름 대소문자를 가리지 않는다", () => {
    expect(htmlToPlainText("a</P>b")).toBe("a\nb");
    expect(htmlToPlainText("a<BR>b")).toBe("a\nb");
  });

  it("C10 목록 밖 태그는 줄바꿈을 내지 않는다 — 한 낱말 안의 꾸밈은 붙인다 (T-2068, 사용자 2026-12-15)", () => {
    expect(htmlToPlainText("a</span>b")).toBe("ab");
    expect(htmlToPlainText("a</a>b")).toBe("ab");
  });
});

describe("htmlToPlainText — 닫히지 않은 태그 (T-2063)", () => {
  it.each([
    ["<script>x", "x"],
    ["<style>x</script>y", "x y"],
    ["<SCRIPT>x</Script>y", "y"],
    ["<script>x</script >y", "y"],
    ["<script>a<style>b</script>c</style>d", "c d"],
    ["<style>a<script>b</style>c</script>d", "c d"],
    ["<script>a</script>b<script>c</script>d", "b d"],
    ["<script>a<style>b</style>c", "a c"],
    ["<scripts>a</scripts>b", "a b"],
    ["a < b", "a < b"],
    ["a < b > c", "a c"],
    ["a <", "a <"],
    ["a<b c", "a<b c"],
    ["a > b", "a > b"],
    ["a</p><b", "a\n<b"],
  ])("HME-02 결과 글은 정규식이던 때와 같다 — %j", (html, expected) => {
    expect(htmlToPlainText(html)).toBe(expected);
  });

  it("HML-02 긴 글에서도 오래 걸리지 않는다", () => {
    for (const unit of ["<script>", "<style>", "<", "<a ", "</script", "</p ", "<br ", " ", "\n", "\t", "&nbsp;"]) {
      const text = unit.repeat(Math.ceil(1_100_000 / unit.length));
      for (const variant of [text, `${text}x`]) {
        const start = performance.now();
        htmlToPlainText(variant);
        expect(performance.now() - start, JSON.stringify(unit)).toBeLessThan(10_000);
      }
    }
  });
});

const ARTICLE = `
  <html>
    <head><title>Test Page</title></head>
    <body>
      <nav><a href="/home">Home</a> <a href="/about">About</a></nav>
      <article>
        <h1>Article Title</h1>
        <p>This is the main article content with enough text to be readable by the Readability library.</p>
        <p>More content here to ensure the article is long enough to be extracted properly. <a href="/more">Read more</a></p>
        <ul><li>first point</li><li>second point</li></ul>
      </article>
    </body>
  </html>
`;

describe("extractHtml", () => {
  it("X7 정상 기사 → readability 추출, 제목 채움, 상대 링크는 페이지 URL 기준", async () => {
    const result = await extractHtml({ html: ARTICLE, url: "https://example.com/post/1", extractMode: "markdown", readability: true });
    expect(result.extractor).toBe("readability");
    expect(result.skipped).toBeUndefined();
    expect(result.title).toBe("Test Page");
    expect(result.text).toContain("main article content");
    expect(result.text).toContain("[Read more](https://example.com/more)");
    expect(result.text).toContain("- first point");
  });

  it("X7 text 모드는 Markdown 표시 없이 글자만", async () => {
    const result = await extractHtml({ html: ARTICLE, url: "https://example.com", extractMode: "text", readability: true });
    expect(result.extractor).toBe("readability");
    expect(result.text).toContain("main article content");
    expect(result.text).not.toContain("](");
    expect(result.text).not.toContain("##");
  });

  it("X6 readability: false → 오류 아님, 전체 페이지를 DOM 변환", async () => {
    const result = await extractHtml({ html: ARTICLE, url: "https://example.com/post/1", extractMode: "markdown", readability: false });
    expect(result.extractor).toBe("dom");
    expect(result.skipped).toBe("readability-disabled");
    expect(result.title).toBe("Test Page");
    expect(result.text).toContain("[Home](https://example.com/home)");
    expect(result.text).toContain("# Article Title");
  });

  it("X6 페이지의 <base> 가 있으면 그 기준으로 상대 링크를 푼다", async () => {
    const html = '<html><head><base href="https://cdn.example.org/root/"></head><body><p><a href="x">t</a></p></body></html>';
    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: false });
    expect(result.text).toBe("[t](https://cdn.example.org/root/x)");
  });

  it("X4 Readability 가 빈 결과를 내면 → readability-empty, DOM 변환으로 본문이 남는다", async () => {
    const html = "<html><head><title>Empty</title></head><body><div><img alt=\"only image\" src=\"a.png\"></div></body></html>";
    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: true });
    expect(result.skipped).toBe("readability-empty");
    expect(result.extractor).toBe("dom");
    expect(result.text).toContain("only image");
  });

  it("X1 1,000,001자 HTML → DOM 을 만들지 않고 plain, 2초 안", async () => {
    const filler = "x".repeat(1_000_001 - "<p></p>".length);
    const html = `<p>${filler}</p>`;
    expect(html.length).toBe(1_000_001);
    const started = performance.now();
    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: true });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(result.extractor).toBe("plain");
    expect(result.skipped).toBe("too-large");
    expect(result.text).not.toContain("<");
  });

  it("X2 <div> 5,000단 중첩 → 예외 없이 too-deep, DOM 변환, 안쪽 텍스트 포함, 5초 안", async () => {
    const depth = 5_000;
    const html = `<html><body>${"<div>".repeat(depth)}deep inner text${"</div>".repeat(depth)}</body></html>`;
    expect(html.length).toBeLessThan(1_000_000);
    const started = performance.now();
    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "markdown", readability: true });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result.skipped).toBe("too-deep");
    expect(result.extractor).toBe("dom");
    expect(result.text).toContain("deep inner text");
  });

  it("X2 <html> 없는 조각이어도 깊은 중첩의 텍스트를 잃지 않는다", async () => {
    const depth = 5_000;
    const html = `${"<div>".repeat(depth)}fragment text${"</div>".repeat(depth)}`;
    const result = await extractHtml({ html, url: "https://example.com/", extractMode: "text", readability: true });
    expect(result.skipped).toBe("too-deep");
    expect(result.text).toContain("fragment text");
  });
});

describe("태그만 걷는 길 (T-2068)", () => {
  it.each([
    ["ig<b></b>nore", "ignore"],
    ['ig<B class="x">n</B>ore', "ignore"],
    ["ig<!-- a > b -->nore", "ignore"],
  ])("HPS-01 한 낱말 안의 꾸밈과 주석은 붙는다 — %j", (html, expected) => {
    expect(htmlToPlainText(html)).toBe(expected);
  });

  it.each(["a<td>b", "a<img>b", "a<bx>b", "a<address>b"])("HPS-02 그 밖의 태그는 칸이다 — %j", (html) => {
    expect(htmlToPlainText(html)).toBe("a b");
  });

  it("HPS-03 주석이 긴 글에서도 오래 걸리지 않는다", () => {
    for (const unit of ["<!--", "<!-- -->", "ig<!--x-->", "<b>"]) {
      const text = unit.repeat(Math.ceil(1_100_000 / unit.length));
      for (const variant of [text, `${text}x`]) {
        const start = performance.now();
        htmlToPlainText(variant);
        expect(performance.now() - start, JSON.stringify(unit)).toBeLessThan(10_000);
      }
    }
  });
});

describe("잘못된 문자 참조 (T-2067)", () => {
  const BAD = ["&#0;", "&#x0;", "&#xD800;", "&#xDFFF;", "&#55296;", "&#x110000;", "&#99999999999999999999;", "&#99999999;"];

  it.each(BAD)("HPC-01 %s → U+FFFD", (ref) => {
    expect(decodeEntities(`a${ref}b`)).toBe("a\uFFFDb");
    expect(htmlToPlainText(`<p>a${ref}b</p>`)).toBe("a\uFFFDb");
  });

  it.each([
    ["&#65;", "A"],
    ["&#x1F600;", "\u{1F600}"],
    ["&#x10FFFF;", "\u{10FFFF}"],
    ["&#xD7FF;", "\uD7FF"],
    ["&#xE000;", "\uE000"],
  ])("HPC-02 %s 는 그 문자", (ref, expected) => {
    expect(decodeEntities(ref)).toBe(expected);
  });

  it("HPC-03 100만 자가 넘는 HTML 도 던지지 않고, DOM 길과 같은 글자로 읽는다", async () => {
    const html = `<p>a&#99999999;b&#xD800;c</p>`;
    const big = `${html}<p>${"x".repeat(1_000_001)}</p>`;
    const plain = await extractHtml({ html: big, url: "https://example.com/", extractMode: "text", readability: false });
    const dom = await extractHtml({ html, url: "https://example.com/", extractMode: "text", readability: false });
    expect(plain.extractor).toBe("plain");
    expect(plain.text.startsWith("a\uFFFDb\uFFFDc")).toBe(true);
    expect(dom.text).toBe("a\uFFFDb\uFFFDc");
  });
});

/** Readability 가 본문으로 고르는 기사. */
const article = (body: string) =>
  `<html><head><title>T</title></head><body><article><h1>Heading</h1><p>This is the main article content with enough text to be readable by the Readability library.</p>${body}<p>More content here to ensure the article is long enough to be extracted properly by the reader.</p></article></body></html>`;

describe("Readability 의 text 모드 (T-2068)", () => {
  it("HPG-06 블록·줄바꿈·목록·표 칸·그림 사이가 떨어진다", async () => {
    const body = '<p>w1</p><p>w2</p><h2>w3</h2><p>w4<br>w5</p><ul><li>w6</li><li>w7</li></ul><table><tr><td>w8</td><td>w9</td></tr></table><p>w10<img alt="w11" src="i.png">w12</p>';
    const result = await extractHtml({ html: article(body), url: "https://example.com/", extractMode: "text", readability: true });
    expect(result.extractor).toBe("readability");
    const words = result.text.split(/\s+/);
    for (let i = 1; i <= 12; i += 1) expect(words, `w${String(i)}`).toContain(`w${String(i)}`);
  });

  it("HPG-07 원문의 글자와 문단 안 줄바꿈은 그대로, 한 낱말 안의 꾸밈은 붙는다", async () => {
    const body = "<p>2 * 3 * 4</p><p>[a](b)</p><p># not heading</p><p>line one\nline two</p><p>ig<b>n</b>ore</p>";
    const result = await extractHtml({ html: article(body), url: "https://example.com/", extractMode: "text", readability: true });
    expect(result.extractor).toBe("readability");
    for (const kept of ["2 * 3 * 4", "[a](b)", "# not heading", "line one\nline two", "ignore"]) expect(result.text).toContain(kept);
  });
});
