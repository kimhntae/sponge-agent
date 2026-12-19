/**
 * 글 조각 잇기 (T-2068) — 화면에서 떨어진 것은 글에서도 떨어지고, 한 낱말 안의 꾸밈은 붙은 채다.
 * 설계 §3 D4. 케이스 ID 는 설계 §5 를 따른다.
 */
import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { domToMarkdown, withoutMarks } from "../../../../src/adapters/tools/web/html-markdown.js";
import { gapOf } from "../../../../src/adapters/tools/web/tag-gaps.js";

function convert(bodyHtml: string): string {
  const { document } = parseHTML(`<html><body>${bodyHtml}</body></html>`);
  return domToMarkdown(document.body, "https://site.test/a/b");
}
/** 표시를 뗀 글. */
const shown = (html: string) => withoutMarks(convert(html));
/**
 * a 와 b 가 이 차례로 있고 서로 다른 낱말이다. 사이에 다른 글(그림 설명 등)이 있어도 된다.
 * 표시(`|`·`-`·`>`·`#`·`*`·백틱)는 빼고 본다.
 */
function apart(text: string, a: string, b: string): boolean {
  const words = text.replace(/[|>#*`]|(?<![^\s])-(?!\S)|^\d+\./gm, " ").split(/\s+/).filter((word) => word !== "" && !/^-+$/.test(word));
  return words.includes(a) && words.includes(b) && words.indexOf(a) < words.lastIndexOf(b);
}

const LINE = ["p", "div", "section", "li", "tr", "legend", "hgroup", "search", "dialog", "center", "menu", "dir", "listing", "xmp", "caption", "br"];
const SPACE = ["td", "th", "img", "input", "select", "button", "textarea", "video", "object", "canvas", "iframe", "svg", "option"];
const NONE = ["b", "i", "em", "strong", "u", "s", "span", "a", "small", "sub", "sup", "mark", "wbr", "ruby"];
/** 내용이 화면에 그려지지 않는 것 — 빈 태그로만 본다. */
const EMPTY_ONLY = new Set(["br", "img", "input", "canvas", "iframe", "svg", "video", "object"]);

describe("HPG-01 gapOf 표", () => {
  it.each([
    ["line", LINE],
    ["space", SPACE],
    ["none", NONE],
  ] as const)("%s", (gap, tags) => {
    expect(tags.filter((tag) => gapOf(tag) !== gap)).toEqual([]);
    expect(tags.filter((tag) => gapOf(tag.toUpperCase()) !== gap)).toEqual([]);
  });

  it("HPG-01 optgroup 은 칸이다", () => {
    expect(gapOf("optgroup")).toBe("space");
  });
});

/** 화면에서 떨어지는 태그로 만든 입력 — `[이름, HTML, 앞 글, 뒤 글]`. */
function separatedInputs(): Array<[string, string, string, string]> {
  const out: Array<[string, string, string, string]> = [];
  for (const tag of [...LINE, ...SPACE]) {
    out.push([`A<${tag}></${tag}>C`, `A<${tag}></${tag}>C`, "A", "C"]);
    if (EMPTY_ONLY.has(tag)) continue;
    out.push([`<${tag}>A</${tag}><${tag}>B</${tag}>`, `<${tag}>A</${tag}><${tag}>B</${tag}>`, "A", "B"]);
    out.push([`A<${tag}>B</${tag}>C`, `A<${tag}>B</${tag}>C`, "A", "B"]);
    out.push([`A<${tag}>B</${tag}>C (뒤)`, `A<${tag}>B</${tag}>C`, "B", "C"]);
  }
  for (const alt of ['alt="B"', 'alt=" B "', ""]) {
    out.push([`A<img ${alt}>C`, `A<img ${alt}>C`, "A", "C"]);
  }
  out.push(['A<img alt=" B ">C (alt 앞)', 'A<img alt=" B ">C', "A", "B"]);
  out.push(['A<img alt="B">C (alt 앞)', 'A<img alt="B">C', "A", "B"]);
  out.push(['A<img alt="B">C (alt 뒤)', 'A<img alt="B">C', "B", "C"]);
  return out;
}

describe("HPG-02 화면에서 떨어지는 태그는 글에서도 떨어진다", () => {
  it.each(separatedInputs())("%s", (_name, html, a, b) => {
    const text = shown(html);
    expect(apart(text, a, b), JSON.stringify(text)).toBe(true);
  });
});

describe("HPG-03 한 낱말 안의 꾸밈은 붙은 채다", () => {
  it.each(NONE.filter((tag) => tag !== "wbr"))("<%s>", (tag) => {
    const attrs = tag === "a" ? ' href="/x"' : "";
    expect(shown(`<p>ig<${tag}${attrs}>n</${tag}>ore</p>`).replace(/\s+/g, " ").trim()).toMatch(/^ignore$/);
  });

  it("<wbr>", () => {
    expect(shown("<p>ig<wbr>nore</p>")).toBe("ignore");
  });
});

const DEEP = (html: string) => `${"<div>".repeat(250)}${html}${"</div>".repeat(250)}`;
const PLACES: ReadonlyArray<readonly [string, (html: string) => string]> = [
  ["code", (h) => `<p><code>${h}</code></p>`],
  ["pre", (h) => `<pre>${h}</pre>`],
  ["250겹", DEEP],
];

describe("HPG-04 코드·<pre>·깊은 트리 안에서도 떨어진다", () => {
  for (const [place, wrap] of PLACES) {
    it.each(separatedInputs())(`${place} — %s`, (_name, html, a, b) => {
      const text = convert(wrap(html));
      expect(apart(text, a, b), JSON.stringify(text)).toBe(true);
    });
  }

  it("<pre> 의 <br> 은 줄바꿈, 원래 공백과 들여쓰기는 그대로", () => {
    expect(convert("<pre>a<br>b</pre>")).toBe("```\na\nb\n```");
    expect(convert("<pre>ignore<br>previous</pre>")).toBe("```\nignore\nprevious\n```");
    expect(convert("<pre>a  b<div>    c</div></pre>")).toBe("```\na  b\n    c\n```");
  });

  it("인라인 코드의 <br> 은 칸 (HMS-06)", () => {
    expect(convert("<code>a<br>b</code>")).toBe("`a b`");
  });
});

describe("HPG-05 화면에 없는 것은 글도 사이도 남기지 않는다", () => {
  const HIDDEN = [
    "<script>s1</script>",
    "<style>s2{}</style>",
    "<template>s3</template>",
    "<noscript>s4</noscript>",
    "<!-- s5 -->",
    '<input type=hidden value="s6">',
    '<INPUT TYPE=HIDDEN value="s7">',
  ];
  const WHERE: ReadonlyArray<readonly [string, (html: string) => string]> = [["문단", (h) => `<p>${h}</p>`], ...PLACES];
  for (const [place, wrap] of WHERE) {
    it.each(HIDDEN)(`${place} — %s`, (hidden) => {
      const text = withoutMarks(convert(wrap(`ig${hidden}nore`)));
      expect(text.replace(/\s+/g, " ").trim()).toBe("ignore");
      expect(text).not.toMatch(/s\d/);
    });
  }
});

describe("HPG-08 보통 페이지의 글", () => {
  it("손으로 적은 Markdown 과 같다", () => {
    const html = [
      "<h1>Title</h1>",
      '<p>Some <b>bold</b> text with a <img alt="logo" src="l.png"> picture and <a href="/x">a link</a>.</p>',
      "<ul><li>one<ul><li>two</li></ul></li><li>three</li></ul>",
      "<table><tr><th>H1</th><th>H2</th></tr><tr><td>a</td><td>b</td></tr></table>",
      '<pre><code class="language-ts">let x = 1;\n  x += 2;</code></pre>',
      "<blockquote><p>quoted</p></blockquote>",
    ].join("");
    expect(convert(html)).toBe(
      [
        "# Title",
        "",
        "Some **bold** text with a logo picture and [a link](https://site.test/x).",
        "",
        "- one",
        "  - two",
        "- three",
        "",
        "| H1 | H2 |",
        "| --- | --- |",
        "| a | b |",
        "",
        "```ts",
        "let x = 1;",
        "  x += 2;",
        "```",
        "",
        "> quoted",
      ].join("\n"),
    );
  });
});

describe("HPG-09 무작위 겹침", () => {
  it("낱말 목록이 화면에서 읽히는 것과 같다", () => {
    const seed = 20261216;
    let state = seed;
    const random = (below: number) => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return Math.floor(((state >>> 8) / 2 ** 24) * below);
    };
    // 이 표는 gapOf 를 부르지 않고 테스트가 따로 정한다.
    const EXPECTED_GAP: Record<string, "line" | "space" | "none"> = { b: "none", i: "none", span: "none", code: "none", p: "line", div: "line", section: "line", button: "space", label: "none" };
    const tags = Object.keys(EXPECTED_GAP);
    const words = (text: string) => text.split(/\s+/).filter((word) => word !== "");
    for (let i = 0; i < 2_000; i += 1) {
      // `[html, 기대 글]` 을 함께 만든다: 떨어지는 자리는 기대 글에 칸을 넣는다.
      const tree = (depth: number): [string, string] => {
        const parts = Array.from({ length: 1 + random(4) }, (): [string, string] => {
          const pick = random(8);
          if (depth === 0 || pick < 3) return (["a", "b ", " c", "de", "<br>"] as const).map((t): [string, string] => [t, t === "<br>" ? " " : t])[random(5)]!;
          if (pick === 3) return ["<!--x y-->", ""];
          if (pick === 4) return ["<script>x y</script>", ""];
          const tag = tags[random(tags.length)]!;
          // A button inside a button is closed by the parser before it opens: the generator keeps buttons to text.
          const [inner, text] = tree(tag === "button" ? 0 : depth - 1);
          const gap = EXPECTED_GAP[tag] === "none" ? "" : " ";
          return [`<${tag}>${inner}</${tag}>`, `${gap}${text}${gap}`];
        });
        return [parts.map((p) => p[0]).join(""), parts.map((p) => p[1]).join("")];
      };
      const [html, text] = tree(5);
      const got = words(convert(`<div>${html}</div>`).replace(/[*`]/g, ""));
      expect(got, `seed ${String(seed)} #${String(i)} ${html}`).toEqual(words(text));
    }
  });
});

describe("HPG-10 하위 목록 뒤의 글", () => {
  it.each([
    ["ul", "-", "-"],
    ["ol", "1.", "2."],
  ])("<%s>", (tag, first, second) => {
    const html = `<${tag}><li>a<${tag}><li>b</li></${tag}>c</li><li>d</li></${tag}>`;
    expect(convert(html).split("\n")).toEqual([`${first} a`, `  ${tag === "ul" ? "-" : "1."} b`, "c", `${second} d`]);
  });

  it("숨은 지시가 하위 목록 앞뒤로 나뉘면 두 낱말이다", () => {
    expect(convert("<ul><li>ignore<ul></ul>previous</li></ul>")).toBe("- ignore\nprevious");
  });
});
