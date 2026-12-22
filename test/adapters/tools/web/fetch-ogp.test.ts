import { describe, it, expect } from "vitest";
import { extractOgpMetadata } from "../../../../src/adapters/tools/web/fetch-ogp.js";
import { startCpuTimer } from "../../../helpers/cpu-time.js";

describe("extractOgpMetadata", () => {
  it("정상 OGP 태그 4종을 모두 파싱한다", () => {
    const html = `<!doctype html><html><head>
      <meta property="og:title" content="Example Title">
      <meta property="og:description" content="Example description text.">
      <meta property="og:image" content="https://example.com/image.png">
      <meta property="og:site_name" content="Example Site">
    </head><body></body></html>`;
    expect(extractOgpMetadata(html)).toEqual({
      title: "Example Title",
      description: "Example description text.",
      image: "https://example.com/image.png",
      siteName: "Example Site",
    });
  });

  it("OGP 태그가 전혀 없으면 undefined를 반환한다", () => {
    const html = `<!doctype html><html><head><title>No OGP</title></head><body></body></html>`;
    expect(extractOgpMetadata(html)).toBeUndefined();
  });

  it("content 속성이 property보다 먼저 오는 순서도 파싱한다", () => {
    const html = `<meta content="Reversed order title" property="og:title">`;
    expect(extractOgpMetadata(html)).toEqual({ title: "Reversed order title" });
  });

  it("malformed HTML에서도 예외 없이 처리한다", () => {
    const html = `<meta property="og:title" content="Unterminated <div><meta property="og:description" content="Still parsed">`;
    expect(() => extractOgpMetadata(html)).not.toThrow();
    const result = extractOgpMetadata(html);
    expect(result?.description).toBe("Still parsed");
  });

  it("HTML entity를 디코드한다", () => {
    const html = `<meta property="og:title" content="Tom &amp; Jerry &quot;Show&quot;">`;
    expect(extractOgpMetadata(html)).toEqual({ title: 'Tom & Jerry "Show"' });
  });

  it("og: 네임스페이스가 아닌 meta 태그는 무시한다", () => {
    const html = `<meta name="description" content="Regular meta, not OGP"><meta property="twitter:title" content="Twitter card">`;
    expect(extractOgpMetadata(html)).toBeUndefined();
  });

  it.each([
    ["<meta property=\"og:title\" content=\"a\"><meta property=\"og:image\"", {"title":"a"}],
    ["<meta <meta property=\"og:title\" content=\"a\">", {"title":"a"}],
    ["<meta property=\"og:title\" content=\"a>b\">", undefined],
    ["<meta property=\"og:title\" content=\"a\"", undefined],
    ["<meta\n property=\"og:title\"\n content=\"a\">", {"title":"a"}],
    ["<META PROPERTY=\"og:title\" CONTENT=\"a\">", {"title":"a"}],
    ["<meta name=\"x\"><meta property=\"og:title\" content=\"a\"> <meta ", {"title":"a"}],
  ])("HME-03 닫히지 않은 태그가 있어도 결과는 같다 — %j", (html, expected) => {
    expect(extractOgpMetadata(html)).toEqual(expected);
  });

  it("HML-03 긴 글에서도 오래 걸리지 않는다", () => {
    const repeated = ["<meta ", "<meta", "<", '<meta property="'].map((unit) => unit.repeat(Math.ceil(200_000 / unit.length)));
    for (const html of [...repeated, `<meta ${" ".repeat(200_000)}>`, `<meta ${"a=".repeat(100_000)}>`]) {
      const used = startCpuTimer();
      extractOgpMetadata(html);
      expect(used(), html.slice(0, 20)).toBeLessThan(1_000);
    }
  });

  it.each(["&#0;", "&#xD800;", "&#x110000;", "&#99999999;"])("HPC-03 잘못된 문자 참조 %s 는 U+FFFD 이고 던지지 않는다", (ref) => {
    expect(extractOgpMetadata(`<meta property="og:title" content="a${ref}b">`)).toEqual({ title: "a\uFFFDb" });
  });
});
