/**
 * DOM → Markdown 변환기 — 요소별 변환 표(X8), 아주 깊은 트리(X3), 꾸밈 안쪽 공백(T-2062), 길이에 비례하는 시간(T-2063).
 */
import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { domToMarkdown, markdownToText, withoutMarks } from "../../../../src/adapters/tools/web/html-markdown.js";

function convert(bodyHtml: string, pageUrl = "https://site.test/a/b"): string {
  const { document } = parseHTML(`<html><body>${bodyHtml}</body></html>`);
  return domToMarkdown(document.body, pageUrl);
}

describe("X8 변환 표", () => {
  it.each([
    ["제목", "<h2>Sub</h2>", "## Sub"],
    ["링크 — 상대 URL 은 페이지 기준 절대화", '<p><a href="/docs/x">t</a> and <a href="https://a.com/">abs</a></p>', "[t](https://site.test/docs/x) and [abs](https://a.com/)"],
    ["강조·인라인 코드", "<p><strong>b</strong> <em>i</em> <code>x</code></p>", "**b** *i* `x`"],
    ["코드 블록 — 엔티티는 풀고 공백은 그대로", "<pre><code>a&lt;b\n  c</code></pre>", "```\na<b\n  c\n```"],
    ["코드 블록 언어", '<pre><code class="language-ts">let x</code></pre>', "```ts\nlet x\n```"],
    ["2단 중첩 목록", "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>", "- a\n  - b\n- c"],
    ["번호 목록", "<ol><li>one</li><li>two</li></ol>", "1. one\n2. two"],
    ["인용", "<blockquote><p>q1</p><p>q2</p></blockquote>", "> q1\n>\n> q2"],
    [
      "표 — 헤더·구분행·셀 안 | 이스케이프",
      "<table><thead><tr><th>H1</th><th>H2</th></tr></thead><tbody><tr><td>a|b</td><td>c</td></tr><tr><td>d</td><td>e</td></tr></tbody></table>",
      "| H1 | H2 |\n| --- | --- |\n| a\\|b | c |\n| d | e |",
    ],
    ["이미지는 alt", '<p><img alt="x" src="y.png"></p>', "x"],
    [
      "script·style·noscript·template·svg 내용 제거",
      "<script>s()</script><style>.a{}</style><noscript>n</noscript><template>t</template><svg><text>v</text></svg><p>kept</p>",
      "kept",
    ],
  ])("X8 %s", (_label, html, expected) => {
    expect(convert(html)).toBe(expected);
  });

  it("X8 페이지 URL 이 없으면 상대 링크를 그대로 둔다", () => {
    const { document } = parseHTML('<html><body><a href="/x">t</a></body></html>');
    expect(domToMarkdown(document.body)).toBe("[t](/x)");
  });
});

describe("X3 아주 깊은 트리", () => {
  it("X3 50,000단 중첩도 스택 넘침 없이 안쪽 텍스트를 담는다", () => {
    const depth = 50_000;
    const { document } = parseHTML(`<html><body>${"<div>".repeat(depth)}inner text${"</div>".repeat(depth)}</body></html>`);
    expect(() => domToMarkdown(document.body)).not.toThrow();
    expect(domToMarkdown(document.body)).toContain("inner text");
  });
});

describe("markdownToText", () => {
  it("제목 표시를 지우고 글자는 남긴다", () => {
    const result = markdownToText("# Title\nsome text");
    expect(result).not.toContain("#");
    expect(result).toContain("Title");
  });

  it("코드 펜스를 지운다", () => {
    const result = markdownToText("```js\nconst x = 1;\n```\nsome text");
    expect(result).not.toContain("```");
    expect(result).toContain("some text");
  });

  it("링크는 글자만 남긴다", () => {
    const result = markdownToText("[link text](https://example.com)");
    expect(result).toContain("link text");
    expect(result).not.toContain("https://example.com");
  });

  it("표의 이스케이프된 | 는 글자로 남긴다", () => {
    expect(markdownToText("| a \\| b | c |\n| --- | --- |\n| d | e |")).toContain("a | b");
  });
});

describe("withoutMarks — 변환이 붙인 줄머리를 뗀다 (T-2055)", () => {
  it.each([
    ["인용", "<blockquote><p>q1</p><p>q2</p></blockquote>", "q1\n\nq2"],
    ["겹친 인용·목록", "<blockquote><blockquote><ul><li>a<ul><li>b</li></ul></li></ul></blockquote></blockquote>", "a\nb"],
    ["번호 목록", "<ol><li>one</li><li>two</li></ol>", "one\ntwo"],
    ["제목", "<p>a</p><h2>b</h2>", "a\n\nb"],
    ["한 칸 표", "<table><tr><th>a</th></tr><tr><td>b</td></tr></table>", "a\nb"],
  ])("%s", (_name, html, expected) => {
    expect(withoutMarks(convert(html))).toBe(expected);
  });

  it("LP-21 긴 글에서도 오래 걸리지 않는다", () => {
    const size = 1_000_000;
    for (const unit of ["a plain line of text\n", "> ", " ", "|", "1. ", "\\|", "1", " |", "# "]) {
      const text = unit.repeat(Math.ceil(size / unit.length));
      const start = performance.now();
      withoutMarks(text);
      withoutMarks(`${text}x`);
      expect(performance.now() - start, JSON.stringify(unit)).toBeLessThan(2_000);
    }
  });
});

describe("withoutMarks — 변환이 줄 안에 붙인 표시를 뗀다 (T-2060)", () => {
  const read = (html: string) => withoutMarks(convert(html)).replace(/\s+/g, " ").trim();
  const table = (...rows: string[][]) =>
    `<table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</table>`;

  it.each([
    ["굵게", "<p>a <b>b</b> c</p>", "a b c"],
    ["낱말 일부", "<p>sys<b>tem</b></p>", "system"],
    ["굵게+기울임", "<p><b><i>b</i></b></p>", "b"],
    ["줄을 넘는 굵게", "<p><b>a<br>b</b></p>", "a b"],
    ["코드", "<p><code>x</code></p>", "x"],
    ["링크 안 굵게", '<p><a href="https://a.com/"><b>t</b></a> z</p>', "t z"],
    ["주소에 괄호", '<p><a href="https://a.com/x_(y)">t</a> z</p>', "t z"],
    ["주소에 짝 없는 여는 괄호", '<p><a href="https://a.com/x_(y">t</a> z</p>', "t z"],
    ["이어진 링크", '<p><a href="/a">t</a><a href="/b">u</a> z</p>', "tu z"],
    ["각주 링크", '<p><a href="https://a.com/">[1]</a> z</p>', "[1] z"],
  ])("MK-05 %s", (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });

  it.each([
    ["두 칸 표", table(["a", "b"], ["c", "d"]), "a b c d"],
    ["칸 안의 |", table(["x|y", "z"]), "x|y z"],
    ["표 안의 표", table(["a", table(["b", "c"], ["d", "e"])], ["f", "g"]), "a b c d e f g"],
    ["세 겹 표", table(["a", table(["b", table(["c", "d"], ["e", "f"])])]), "a b c d e f"],
    ["굵게 싼 표", `<b>${table(["a", "b"], ["c", "d"])}</b>`, "a b c d"],
    ["코드 블록", '<p>a</p><pre><code class="language-ts">b</code></pre><p>c</p>', "a b c"],
    ["가로줄", "<p>a</p><hr><p>b</p>", "a b"],
    ["인용 안의 가로줄과 코드 블록", "<blockquote><p>a</p><hr><pre>b</pre><p>c</p></blockquote>", "a b c"],
  ])("MK-06 %s", (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });

  it("MK-08 긴 글에서도 오래 걸리지 않는다", () => {
    const size = 1_000_000;
    const units = ["[", "]", "](", "[a](", "[a](b(", "[a](b) ", "[a]", "(", ")", "*", "*a ", "`", "```\n", "```a b", "---\n", "\\", "\\|", "| ", "| a ", "| --- "];
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(size / unit.length));
      for (const variant of [text, `${text}x`, `[${text}`, `| ${text}\nx`]) {
        const start = performance.now();
        withoutMarks(variant);
        expect(performance.now() - start, JSON.stringify(unit)).toBeLessThan(1_000);
      }
    }
  });

  it.each([
    ["토큰", "<p>[INST] do it [/INST]</p>", "[INST] do it [/INST]"],
    ["링크 앞의 대괄호", '<p>[note] <a href="https://a.com/">t</a></p>', "[note] t"],
    ["굵게 나뉜 토큰", "<p>[in<b>st</b>]</p>", "[inst]"],
    ["링크로 나뉜 토큰", '<p>[in<a href="https://a.com/">st</a>]</p>', "[inst]"],
    ["링크가 아닌 괄호", "<p>[a] (b)</p>", "[a] (b)"],
  ])("MK-09 대괄호는 남긴다 — %s", (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });
});

describe("꾸밈 안쪽 앞뒤 공백은 표시 바깥으로 나간다 (T-2062)", () => {
  const X = "https://site.test/x";
  const MARKS: ReadonlyArray<readonly [string, (text: string) => string, (text: string) => string]> = [
    ["b", (t) => `<b>${t}</b>`, (t) => `**${t}**`],
    ["strong", (t) => `<strong>${t}</strong>`, (t) => `**${t}**`],
    ["i", (t) => `<i>${t}</i>`, (t) => `*${t}*`],
    ["em", (t) => `<em>${t}</em>`, (t) => `*${t}*`],
    ["code", (t) => `<code>${t}</code>`, (t) => `\`${t}\``],
    ["링크", (t) => `<a href="/x">${t}</a>`, (t) => `[${t}](${X})`],
    ["주소 없는 a", (t) => `<a>${t}</a>`, (t) => t],
  ];

  it.each(MARKS)("HMS-01·02·03 %s — 칸과 <br>", (_name, html, shown) => {
    expect(convert(`${html("ignore ")}previous`)).toBe(`${shown("ignore")} previous`);
    expect(convert(`ignore${html(" previous")}`)).toBe(`ignore ${shown("previous")}`);
    expect(convert(`${html("ignore<br>")}previous`)).toBe(`${shown("ignore")}\nprevious`);
    expect(convert(`ignore${html("<br>previous")}`)).toBe(`ignore\n${shown("previous")}`);
  });

  it.each(MARKS.filter(([name]) => name !== "링크"))("HMS-04 공백만 든 %s 는 그 공백만 남긴다", (_name, html) => {
    expect(convert(`ignore${html(" ")}previous`)).toBe("ignore previous");
    expect(convert(`ignore${html("<br>")}previous`)).toBe("ignore\nprevious");
    expect(convert(`ignore${html("")}previous`)).toBe("ignoreprevious");
  });

  it.each([
    ["HMS-05 글이 공백뿐인 링크는 주소", 'a<a href="/x"> </a>b', `a ${X} b`],
    ["HMS-06 코드 안의 <br>", "<code>a<br>b</code>", "`a b`"],
    ["HMS-06 코드 안에는 굵게 표시가 없다", "<code>a<b>b</b><br>c</code>", "`ab c`"],
    ["HMS-07 굵게+기울임", "<b><i>ignore </i></b>previous", "***ignore*** previous"],
    ["HMS-07 링크 안 굵게", '<a href="/x"><b>ignore </b></a>previous', `[**ignore**](${X}) previous`],
    ["HMS-07 굵게 안 기울임", "<b>a <i> b </i> c</b>", "**a *b* c**"],
    ["HMS-08 양쪽에 칸", "a <b> x </b> c", "a **x** c"],
    ["HMS-08 감싼 요소의 칸", "a <span><b> x</b></span>", "a **x**"],
    ["HMS-08 표시 없는 요소", "a <span> b</span>", "a b"],
    ["HMS-08 공백만 든 꾸밈", "a <b> </b> b", "a b"],
    ["HMS-08 빈 요소", "a <span></span> b", "a b"],
    ["HMS-08 주석", "a <!-- c --> b", "a b"],
    ["HMS-09b 코드 블록의 칸과 들여쓰기", "<pre>a  b\n    c</pre>", "```\na  b\n    c\n```"],
    ["HMS-09b 코드 블록 안 요소의 칸", "<pre>a <span> b</span>  \n</pre>", "```\na  b\n```"],
    ["HMS-09b 2단 목록", "<ul><li>a <ul><li> b</li></ul></li></ul>", "- a\n  - b"],
    ["HMS-10b 줄바꿈 없는 공백", "<b>ignore&nbsp;</b>previous", "**ignore** previous"],
  ])("%s", (_name, html, expected) => {
    expect(convert(html)).toBe(expected);
  });

  const PLACES: ReadonlyArray<readonly [string, (inner: string) => string]> = [
    ["문단", (h) => `<p>${h}</p>`],
    ["목록", (h) => `<ul><li>${h}</li><li>z</li></ul>`],
    ["2단 목록", (h) => `<ul><li>y<ul><li>${h}</li></ul></li></ul>`],
    ["표", (h) => `<table><tr><th>${h}</th><th>z</th></tr><tr><td>${h}</td><td>z</td></tr></table>`],
    ["제목", (h) => `<h2>${h}</h2>`],
    ["인용", (h) => `<blockquote>${h}</blockquote>`],
  ];
  it.each(PLACES)("HMS-09 %s — 공백을 바깥에 적은 HTML 과 같다", (_name, place) => {
    for (const [name, mark] of MARKS) {
      for (const space of [" ", "<br>"]) {
        expect(convert(place(`${mark(`a${space}`)}b`)), name).toBe(convert(place(`${mark("a")}${space}b`)));
        expect(convert(place(`b${mark(`${space}a`)}`)), name).toBe(convert(place(`b${space}${mark("a")}`)));
        expect(convert(place(mark(`${space}a${space}`))), name).toBe(convert(place(mark("a"))));
      }
    }
  });

  it.each([
    ["주소 없는 a", "<blockquote><a>x<br></a>y</blockquote>", "> x\n> y"],
    ["굵게 끝", "<blockquote><b>x<br></b>y</blockquote>", "> **x**\n> y"],
    ["굵게 앞", "<blockquote>x<b><br>y</b></blockquote>", "> x\n> **y**"],
    ["겹친 인용", "<blockquote><blockquote><b>x<br></b>y</blockquote></blockquote>", convert("<blockquote><blockquote><b>x</b><br>y</blockquote></blockquote>")],
    ["인용 안의 목록", "<blockquote><ul><li><b>x<br></b>y</li></ul></blockquote>", convert("<blockquote><ul><li><b>x</b><br>y</li></ul></blockquote>")],
    ["목록 안의 인용", "<ul><li><blockquote><b>x<br></b>y</blockquote></li></ul>", convert("<ul><li><blockquote><b>x</b><br>y</blockquote></li></ul>")],
  ])("HMS-13 인용 안에서 살아난 줄에도 인용 표시가 붙는다 — %s", (_name, html, expected) => {
    const shown = convert(html);
    expect(shown).toBe(expected);
    expect(shown.split("\n").filter((line) => !line.includes(">"))).toEqual([]);
    expect(withoutMarks(shown).trim()).toMatch(/^x\s+y$/);
  });

  it("HMS-13 인용 밖의 줄에는 붙지 않는다", () => {
    expect(convert("<p><b>x<br></b>y</p>")).toBe("**x**\ny");
  });

  it.each([
    ["인용 안 굵게의 문단", "<blockquote><b><p>x</p></b>y</blockquote>", "> **x**\n>\n> y"],
    ["인용 안 주소 없는 a 의 문단", "<blockquote><a><p>x</p></a>y</blockquote>", "> x\n>\n> y"],
    ["인용 밖 굵게의 문단", "<b><p>x</p></b>y", "**x**\n\ny"],
  ])("HMS-14 꾸밈 안의 블록이 낸 줄바꿈 — %s", (_name, html, expected) => {
    expect(convert(html)).toBe(expected);
  });

  it.each(["<ul><li>x</li></ul>", "<ol><li>x</li></ol>", "<h2>x</h2>", "<table><tr><td>x</td></tr></table>", "<pre>x</pre>"])(
    "HMS-14 인용 안 꾸밈에 든 %s",
    (inner) => {
      const lines = convert(`<blockquote><b>${inner}</b>y</blockquote>`).split("\n");
      expect(lines.filter((line) => !line.startsWith(">"))).toEqual([]);
      expect(lines.findIndex((line) => line.includes("x"))).toBeLessThan(lines.findIndex((line) => line.includes("y")));
    },
  );

  it.each(["b", "i", "code", "a"])("HMS-15 블록 사이의 공백만 든 <%s> 는 공백만 적은 것과 같다", (tag) => {
    const list = (between: string) => `<ul><li><p>a</p>${between}<p>b</p></li></ul>`;
    for (const place of [(html: string) => html, (html: string) => `<blockquote>${html}</blockquote>`]) {
      expect(convert(place(list(`<${tag}> </${tag}>`)))).toBe(convert(place(list(" "))));
    }
  });

  it("HMS-10 어떻게 겹쳐도 낱말이 붙거나 갈라지지 않는다", () => {
    const seed = 20261215;
    let state = seed;
    const random = (below: number) => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return Math.floor(((state >>> 8) / 2 ** 24) * below);
    };
    const tree = (depth: number): string =>
      Array.from({ length: 1 + random(4) }, () => {
        if (depth === 0 || random(2) === 0) return ["a", "b ", " c", " ", "de f", "<br>"][random(6)]!;
        const tag = ["b", "i", "code", "a", "span"][random(5)]!;
        return `<${tag}>${tree(depth - 1)}</${tag}>`;
      }).join("");
    const words = (text: string) => text.split(/\s+/).filter((word) => word !== "");
    for (let i = 0; i < 2_000; i += 1) {
      const html = tree(5);
      const shown = words(convert(`<p>${html}</p>`).replace(/[*`]/g, ""));
      expect(shown, `seed ${String(seed)} #${String(i)} ${html}`).toEqual(words(html.replace(/<br>/g, " ").replace(/<[^>]*>/g, "")));
    }
  });

  it("HMS-11 아주 깊은 꾸밈과 코드", () => {
    const depth = 5_000;
    expect(convert(`${"<b>x ".repeat(depth)}inner`)).toContain("inner");
    const code = convert(`<code>${"<span>".repeat(depth)}deep<br>end${"</span>".repeat(depth)}</code>`);
    expect(code).toBe("`deep end`");
  });
});

/** 같은 조각을 길게 이은 글을 다 처리하는 데 걸린 시간(ms). 제곱으로 늘면 한도를 몇십 배 넘는다. */
function elapsed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("길이에 비례하는 시간 (T-2063)", () => {
  it.each([
    ["![a](u) b", "a b"],
    ["[a](u) b", "a b"],
    ["[![a](u)](v) b", "a b"],
    ["![](u) b", "b"],
    ["[]()", "[]()"],
    ["[a]()", "a"],
    ["[](b)", "[](b)"],
    ["[a](b", "[a](b"],
    ["[a] (b)", "[a] (b)"],
    ["[a [b](c)", "a [b"],
    ["[[a](b)", "[a"],
    ["[]](b)", "[]](b)"],
    ["[a](b(c)d)", "ad)"],
    ["![a] [b](c)", "![a] b"],
    ["*a **b* c**", "a *b* c**"],
    ["***a***", "*a*"],
    ["**a\nb**", "**a\nb**"],
    ["* a * b", "a * b"],
    ["a * b *c*", "a * b c"],
    ["*a*b*", "a*b"],
    ["**a**b**", "a**b"],
    ["*a* *b*", "a* *b"],
    ["**a*", "*a"],
    ["`a `b` c`", "a b c"],
    ["`a\nb`", "`a\nb`"],
    ["*open", "*open"],
    ["**open", "**open"],
    ["`open", "`open"],
    ["a\\|b | c", "a|b  c"],
    ["a\\\\|b", "a\\|b"],
    ["a  \\|", "a  \\"],
    ["| a |  | b |", "a    b"],
    ["a | b", "a  b"],
    ["|  |", ""],
    ["a\r*b*\r*c\rd*", "a\rb\r*c\rd*"],
    ["*a\u2028b*", "*a\u2028b*"],
    ["*a\u2029b* *c*", "*a\u2029b* c"],
    ["x   ", "x"],
    ["# a **b**", "a b"],
    ["- [a](b) *c*", "a c"],
    ["> `a`", "a"],
  ])("HME-01 보여 주는 글은 정규식이던 때와 같다 — %j", (markdown, expected) => {
    expect(markdownToText(markdown)).toBe(expected);
  });

  it("HML-01 markdownToText", () => {
    const size = 100_000;
    const units = ["[", "]", "](", "[a](", "[a](b(", "[a](b) ", "[a]", "(", ")", "*", "*a ", "`", "```\n", "```a b", "---\n", "\\", "\\|", "| ", "| a ", "| --- ", " ", "![", "![a](", "**", "**a ", " |", "\t"];
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(size / unit.length));
      for (const variant of [text, `${text}x`, `[${text}`, `| ${text}\nx`]) {
        expect(elapsed(() => markdownToText(variant)), JSON.stringify(unit)).toBeLessThan(10_000);
      }
    }
  });

  it.each([
    ["pre 안의 공백", `<pre>a${" ".repeat(100_000)}b</pre>`],
    ["굵게 안의 공백", `<b>a${"&nbsp;".repeat(100_000)}b</b>`],
    ["굵게 안의 <br>", `<b>a${"<br>".repeat(100_000)}b</b>`],
    ["코드 안의 공백", `<code>a${"&nbsp;".repeat(100_000)}b</code>`],
    ["코드 안의 <br>", `<code>a${"<br>".repeat(100_000)}b</code>`],
    ["HMS-12 자식이 많은 문단", `<p>${"<b>x </b>".repeat(100_000)}</p>`],
  ])("HML-04 domToMarkdown — %s", (_name, html) => {
    const { document } = parseHTML(`<html><body>${html}</body></html>`);
    let text = "";
    expect(elapsed(() => (text = domToMarkdown(document.body)))).toBeLessThan(5_000);
    expect(text).not.toBe("");
  });
});

describe("표의 빈 칸 채우기 한도 (T-2067)", () => {
  const table = (rows: string[][]) => `<table>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</table>`;
  /** 첫 행 `wide` 칸, 그 뒤 한 칸짜리 `tall` 행. 칸마다 다른 글. */
  const skewed = (tag: string, wide: number, tall: number) =>
    table([Array.from({ length: wide }, (_, i) => `${tag}h${String(i)}`), ...Array.from({ length: tall }, (_, i) => [`${tag}r${String(i)}`])]);
  const pipes = (text: string) => text.split("|").length - 1;
  /** 칸을 채우지 않았을 때의 `|` 수 상한: 실제 칸 + 구분행 칸 + 행마다 하나. */
  const bound = (cells: number, header: number, rows: number) => cells + header + rows + 100_000;

  it("HPT-01 한도 안의 표는 지금처럼 채운다", () => {
    expect(convert(table([["a", "b", "c"], ["d"]]))).toBe("| a | b | c |\n| --- | --- | --- |\n| d |  |  |");
  });

  it("HPT-02 한도를 넘는 표도 글은 모두 차례대로 남는다", () => {
    const text = convert(skewed("x", 2_000, 2_000));
    const cells = [...Array.from({ length: 2_000 }, (_, i) => `xh${String(i)}`), ...Array.from({ length: 2_000 }, (_, i) => `xr${String(i)}`)];
    let at = 0;
    for (const cell of cells) {
      at = text.indexOf(`| ${cell} |`, at);
      expect(at, cell).toBeGreaterThanOrEqual(0);
    }
    expect(pipes(text)).toBeLessThanOrEqual(bound(4_000, 2_000, 2_001) * 2);
  });

  it("HPT-03 한도는 문서 하나에 하나다", () => {
    const html = Array.from({ length: 10 }, (_, i) => skewed(`t${String(i)}`, 300, 300)).join("<p>-</p>");
    const text = convert(html);
    for (let i = 0; i < 10; i += 1) expect(text).toContain(`| t${String(i)}r299 |`);
    expect(pipes(text)).toBeLessThanOrEqual((600 + 300 + 301) * 10 + 100_000 * 2);
  });

  it("HPT-04 한도가 다음 문서로 넘어가지 않는다", () => {
    convert(Array.from({ length: 10 }, (_, i) => skewed(`t${String(i)}`, 300, 300)).join(""));
    expect(convert(table([["a", "b", "c"], ["d"]]))).toBe("| a | b | c |\n| --- | --- | --- |\n| d |  |  |");
  });
});
