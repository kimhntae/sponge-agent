/**
 * 표준 Markdown → Telegram HTML 변환 — run 20260929_telegram-html-format §5.2·5.3 (H-01~H-19, P-01).
 */
import { describe, it, expect } from "vitest";
import {
  convertMarkdownToTelegramHtml as convert,
  escapeTelegramHtml,
  flattenMarkdownTables as flatten,
  markdownToTelegramHtml as md,
} from "../../../../src/adapters/channels/telegram/markdown-html.js";
import { BOLD_QUOTED_HTML, BOLD_QUOTED_REPLY, CROSSED_EMPHASIS } from "../../../helpers/telegram-bold-quoted-reply.js";

const ALLOWED = new Set(["b", "i", "s", "u", "code", "pre", "a", "blockquote"]);
const SAFE_HREF = /^(https?:|tg:|mailto:)/i;

/** Telegram HTML 불변식: 허용 태그만, 스택 순서로 짝, 태그 밖 날 `<`·`&` 없음, 속성은 a[href 안전 스킴]·code[class=language-*]만. */
function assertTelegramHtml(out: string): void {
  const stack: string[] = [];
  const tagRe = /<(\/?)([a-z]+)((?:\s+[a-z-]+="[^"<]*")*)\s*>/g;
  let text = "";
  let last = 0;
  for (const m of out.matchAll(tagRe)) {
    text += out.slice(last, m.index);
    last = m.index! + m[0].length;
    const [, close, name, attrs] = m;
    expect(ALLOWED.has(name!), `허용 안 된 태그 <${name}>`).toBe(true);
    if (close) {
      expect(stack.pop(), `닫는 태그 </${name}> 순서`).toBe(name);
      continue;
    }
    if (attrs) {
      if (name === "a") expect(attrs).toMatch(/^\s+href="[^"]*"$/);
      else if (name === "code") expect(attrs).toMatch(/^\s+class="language-[\w+#.-]+"$/);
      else throw new Error(`<${name}>에 속성 불가: ${attrs}`);
      if (name === "a") expect(SAFE_HREF.test(/href="([^"]*)"/.exec(attrs)![1]!.replace(/&amp;/g, "&"))).toBe(true);
    }
    stack.push(name!);
  }
  text += out.slice(last);
  expect(stack, "닫히지 않은 태그").toEqual([]);
  expect(text).not.toMatch(/</);
  expect(text).not.toMatch(/&(?!(lt|gt|amp|quot|#\d+);)/);
}

const plain = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("markdownToTelegramHtml — 정확 일치 (H-01~H-19)", () => {
  it.each([
    ["H-01 이스케이프", "a < b & c > d", "a &lt; b &amp; c &gt; d"],
    ["H-02 굵게 **", "**굵게**", "<b>굵게</b>"],
    ["H-02 굵게 __", "__굵게__", "<b>굵게</b>"],
    ["H-03 기울임 *", "*기울임*", "<i>기울임</i>"],
    ["H-03 기울임 _", "_기울임_", "<i>기울임</i>"],
    ["TF-01 한글 조사 *·**", "*italic*은 기울임, **bold**는 굵게예요", "<i>italic</i>은 기울임, <b>bold</b>는 굵게예요"],
    ["TF-02 영문도 같다", "*foo*bar", "<i>foo</i>bar"],
    ["TF-03 조사 붙은 굵게·기울임", "**굵게**를 · *기울임*이", "<b>굵게</b>를 · <i>기울임</i>이"],
    ["TF-04 곱셈 불변", "2*3*4", "2*3*4"],
    ["TF-04 공백 별표 불변", "a * b * c", "a * b * c"],
    ["TF-06 _ 닫는 쪽은 여전히 엄격", "_기울임_은", "_기울임_은"],
    ["TF-08 중첩", "**a *b* c**", "<b>a <i>b</i> c</b>"],
    ["H-04 단어 안 _", "snake_case_name", "snake_case_name"],
    ["H-05 단어 안 _ 둘", "x_1 and y_2", "x_1 and y_2"],
    ["H-06 취소선", "~~취소~~", "<s>취소</s>"],
    ["H-07 인라인 코드 안은 미해석", "`a<b>**c**`", "<code>a&lt;b&gt;**c**</code>"],
    ["H-08 펜스 + 언어", "```ts\nconst a = 1 < 2;\n```", '<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>'],
    ["H-09 펜스 언어 없음", "```\nx < y && z\n```", "<pre><code>x &lt; y &amp;&amp; z</code></pre>"],
    ["H-10 제목 ##", "## 제목", "<b>제목</b>"],
    ["H-10 제목 #", "# 제목", "<b>제목</b>"],
    ["H-11 인용 묶음", "> 첫 줄\n> 둘째 줄", "<blockquote>첫 줄\n둘째 줄</blockquote>"],
    ["H-11b 빈 줄로 끊긴 인용", "> 가\n\n> 나", "<blockquote>가</blockquote>\n\n<blockquote>나</blockquote>"],
    ["H-12 목록", "- a\n* b", "• a\n• b"],
    ["H-13 링크 주소 이스케이프", "[t](https://x.y/?a=1&b=2)", '<a href="https://x.y/?a=1&amp;b=2">t</a>'],
    ["H-15 mailto", "[m](mailto:a@b.c)", '<a href="mailto:a@b.c">m</a>'],
    ["H-15 tg", "[g](tg://resolve?domain=x)", '<a href="tg://resolve?domain=x">g</a>'],
    ["H-18 빈 문자열", "", ""],
    ["H-19 한글·문장부호", "안녕하세요. 오늘은 맑음!", "안녕하세요. 오늘은 맑음!"],
  ])("%s", (_name, input, expected) => {
    const out = md(input);
    expect(out).toBe(expected);
    assertTelegramHtml(out);
  });

  it("H-14 javascript: 링크는 링크로 만들지 않고 글자는 남긴다", () => {
    const out = md("[t](javascript:alert(1))");
    expect(out).not.toContain("<a");
    expect(out).not.toContain("href");
    expect(out).toContain("t");
    assertTelegramHtml(out);
  });

  it("H-16 서식 교차는 짝이 맞는 출력으로, 글자는 모두 남는다", () => {
    const out = md("**a [b** c](https://u)");
    assertTelegramHtml(out);
    const text = plain(out);
    for (const ch of ["a", "b", "c"]) expect(text).toContain(ch);
  });

  it("H-17 닫히지 않은 펜스는 끝까지 코드로 닫힌다", () => {
    const out = md("```ts\nconst a = 1 <\n");
    assertTelegramHtml(out);
    expect(out.trimEnd().startsWith('<pre><code class="language-ts">')).toBe(true);
    expect(out.trimEnd().endsWith("</code></pre>")).toBe(true);
    expect(out).toContain("&lt;");
  });
});

describe("markdownToTelegramHtml — 표는 행마다 목록 한 줄 (T-444, H-20~H-37)", () => {
  const t = (...rows: string[]) => rows.join("\n");

  it.each([
    [
      "H-20 스펙 예시 — 순번 열은 둘째 열과 함께 행 이름",
      t(
        "| 순위 | 종목 | 현재가 | 등락률 | 시가총액 |",
        "|---|---|---|---|---|",
        "| 1 | 삼성전자 (005930) | 218,000원 | -0.68% | 1,274조 |",
        "| 2 | SK하이닉스 (000660) | 190,000원 | +1.2% | 138조 |",
      ),
      "• 1 · 삼성전자 (005930) — 현재가 218,000원 · 등락률 -0.68% · 시가총액 1,274조\n" +
        "• 2 · SK하이닉스 (000660) — 현재가 190,000원 · 등락률 +1.2% · 시가총액 138조",
    ],
    ["H-21 첫 열이 정수가 아니면 첫 열만 행 이름", t("| 종목 | 가격 |", "|---|---|", "| 삼성 | 100 |"), "• 삼성 — 가격 100"],
    [
      "H-22 일부 행만 정수면 순번 열 규칙 미적용",
      t("| 순번 | 이름 |", "|---|---|", "| 1 | 가 |", "| 나 | 다 |"),
      "• 1 — 이름 가\n• 나 — 이름 다",
    ],
    ["H-23 빈 값 칸은 건너뜀", t("| x | y | z |", "|---|---|---|", "| a |  | c |"), "• a — z c"],
    ["H-23 머리가 빈 열은 값만", t("| x |  | z |", "|---|---|---|", "| a | b | c |"), "• a — b · z c"],
    ["H-24 이름 말고 남는 칸이 없으면 이름만", t("| 이름 |", "|---|", "| 삼성 |"), "• 삼성"],
    ["H-25 본문 행이 없으면 머리 이름 한 줄", t("| 종목 | 가격 |", "|---|---|"), "종목 · 가격"],
    ["H-26 이스케이프된 파이프는 칸 안 글자", t("| 식 | 뜻 |", "|---|---|", "| a\\|b | 또는 |"), "• a|b — 뜻 또는"],
    ["H-27 모자란 칸은 빈 칸", t("| a | b | c |", "|---|---|---|", "| 1x | 2 |"), "• 1x — b 2"],
    ["H-27 넘치는 칸은 버린다", t("| a | b | c |", "|---|---|---|", "| x | 2 | 3 | 4 |"), "• x — b 2 · c 3"],
    [
      "H-28 칸 안 인라인 서식",
      t("| 항목 | 값 |", "|---|---|", "| **굵게** | `코드` [링크](https://example.com) |"),
      '• <b>굵게</b> — 값 <code>코드</code> <a href="https://example.com">링크</a>',
    ],
    ["H-29 칸 안 특수문자 이스케이프", t("| 식 | 결과 |", "|---|---|", "| a<b | x & y > z |"), "• a&lt;b — 결과 x &amp; y &gt; z"],
    ["H-30 구분 줄 없는 파이프 문장은 그대로", "a | b\n그다음 글", "a | b\n그다음 글"],
    ["H-31 구분 줄 칸 수가 다르면 표가 아님", t("| a | b | c |", "|---|---|", "| 1 | 2 | 3 |"), t("| a | b | c |", "|---|---|", "| 1 | 2 | 3 |")],
    ["H-32 setext 제목 줄은 표가 아님", "제목\n---", "제목\n──────────"],
    ["H-32 단독 가로줄은 표가 아님", "---", "──────────"],
    ["H-32 파이프 없는 정렬 줄도 표가 아님", "a\n:--", "a\n:--"],
    [
      "H-33 앞뒤 문단은 그대로",
      t("앞 문장", "", "| k | v |", "|---|---|", "| a | 1 |", "", "뒤 문장"),
      t("앞 문장", "", "• a — v 1", "", "뒤 문장"),
    ],
    ["H-33 파이프 없는 줄에서 본문이 끝난다", t("| k | v |", "|---|---|", "| a | 1 |", "끝"), t("• a — v 1", "끝")],
    [
      "H-34 닫힌 펜스 안 표는 그대로",
      t("```", "| a | b |", "|---|---|", "| 1 | 2 |", "```"),
      "<pre><code>| a | b |\n|---|---|\n| 1 | 2 |</code></pre>",
    ],
    [
      "H-34 닫히지 않은 펜스 안 표도 그대로",
      t("```", "| a | b |", "|---|---|", "| 1 | 2 |"),
      "<pre><code>| a | b |\n|---|---|\n| 1 | 2 |</code></pre>",
    ],
    [
      "H-35 기존 블록과 섞여도 표만 바뀐다",
      t("## 제목", "| k | v |", "|---|---|", "| a | 1 |", "- 목록", "> 인용"),
      t("<b>제목</b>", "• a — v 1", "• 목록", "<blockquote>인용</blockquote>"),
    ],
    ["H-36 정렬 구분 줄", t("| k | v |", "|:---:|---:|", "| a | 1 |"), "• a — v 1"],
    ["H-36 바깥 파이프 없는 표", t("k | v", "--|--", "a | 1"), "• a — v 1"],
    [
      "H-37 닫히지 않은 서식 칸이 표 밖 서식을 깨지 않는다",
      t("**굵게**", "| k | v |", "|---|---|", "| **닫히지 않음 | 1 |"),
      t("<b>굵게</b>", "• **닫히지 않음 — v 1"),
    ],
  ])("%s", (_name, input, expected) => {
    const out = md(input);
    expect(out).toBe(expected);
    assertTelegramHtml(out);
  });
});

describe("flattenMarkdownTables — 자르기 전 표 → 목록 줄 (T-445, F-01~F-06·H-38~H-42)", () => {
  const t = (...rows: string[]) => rows.join("\n");
  const table = t("| 종목 | 가격 | 등락 |", "|---|---|---|", "| 삼성 | 100 | +1% |", "| SK | 200 | -2% |");
  const rows = ["- 삼성 — 가격 100 · 등락 +1%", "- SK — 가격 200 · 등락 -2%"];

  it("F-01/H-39 닫힌 펜스 안 표는 그대로", () => {
    const fenced = t("```", "| a | b |", "|---|---|", "| 1 | 2 |", "```");
    expect(flatten(t(fenced, "", table))).toBe(t(fenced, "", ...rows));
  });

  it("H-40 닫히지 않은 펜스 안 표는 끝까지 그대로", () => {
    const open = t("```ts", "| a | b |", "|---|---|", "| 1 | 2 |");
    expect(flatten(t(table, "", open))).toBe(t(...rows, "", open));
  });

  it("F-02 두 번 적용해도 같고, HTML 변환 결과도 같다", () => {
    const inputs = [
      table,
      t("| 순위 | 이름 | 값 |", "|---|---|---|", "| 1 | a\\|b | x |", "| 2 | c |  |"),
      t("| 종목 | 가격 |", "|---|---|"),
      t("|  | x |", "|---|---|", "|  |  |"),
      "표 없는 글\n- 목록",
    ];
    for (const input of inputs) {
      const once = flatten(input);
      expect(flatten(once)).toBe(once);
      expect(md(once)).toBe(md(input));
    }
  });

  it("F-03 표 앞뒤 문단은 그대로", () => {
    expect(flatten(t("앞", "", table, "", "뒤"))).toBe(t("앞", "", ...rows, "", "뒤"));
  });

  it("F-04 본문 행이 없으면 머리 이름 한 줄", () => {
    expect(flatten(t("| 종목 | 가격 |", "|---|---|"))).toBe("종목 · 가격");
  });

  it.each([
    ["구분 줄 없음", "a | b\n그다음"],
    ["칸 수 다른 구분 줄", t("| a | b | c |", "|---|---|", "| 1 | 2 | 3 |")],
    ["파이프 한 개 줄", "x | y"],
    ["setext 제목", "제목\n---"],
  ])("F-05 표 아닌 입력은 그대로 — %s", (_n, input) => {
    expect(flatten(input)).toBe(input);
  });

  it("F-06 표 둘과 사이 문단", () => {
    const second = t("| k | v |", "|---|---|", "| a | 1 |");
    expect(flatten(t(table, "", "사이", "", second))).toBe(t(...rows, "", "사이", "", "- a — v 1"));
  });

  it("H-38 HTML 변환 결과는 T-444 모양 그대로", () => {
    expect(md(table)).toBe("• 삼성 — 가격 100 · 등락 +1%\n• SK — 가격 200 · 등락 -2%");
  });

  it("H-41 한 칸에서 열린 ** 가 다른 칸에서 닫혀도 짝 맞는 HTML, 글자 보존 (D3)", () => {
    const out = md(t("| k | v |", "|---|---|", "| **a | b** |"));
    assertTelegramHtml(out);
    expect(plain(out).replace(/\*/g, "")).toContain("a — v b");
  });

  it.each(["# 제목", "> 인용", "- 목록"])("H-42 머리 이름이 %j 로 시작하는 빈 표도 짝 맞는 HTML, 글자 보존 (D3)", (head) => {
    const out = md(t(`| ${head} | x |`, "|---|---|"));
    assertTelegramHtml(out);
    expect(plain(out)).toContain(head.slice(2));
    expect(plain(out)).toContain("x");
  });
});

describe("markdownToTelegramHtml — 표 속성 검사 (P-02)", () => {
  const pieces = ["a", "**b", "*c*", "`d`", "\\|", "<", "&", "[l](https://x.y)", "", "1", "_e_", "~~f~~"];
  // Deterministic pseudo-random tables so a failure reproduces.
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const cell = () => `${pieces[next(pieces.length)]}${pieces[next(pieces.length)]}`;
  const tables = Array.from({ length: 60 }, () => {
    const cols = 1 + next(5);
    const rowCount = next(6);
    const row = () => `| ${Array.from({ length: cols }, cell).join(" | ")} |`;
    return [row(), `|${"---|".repeat(cols)}`, ...Array.from({ length: rowCount }, row)].join("\n");
  });

  it.each(tables)("%j", (input) => {
    const out = md(input);
    assertTelegramHtml(out);
    expect(out).not.toMatch(/^\|?-{3}/m);
  });
});

describe("markdownToTelegramHtml — 속성 검사 (P-01)", () => {
  const tricky = [
    "a < b & c > d", "**굵게**", "__굵게__", "*기울임*", "_기울임_", "snake_case_name", "x_1 and y_2", "~~취소~~",
    "`a<b>**c**`", "```ts\nconst a = 1 < 2;\n```", "```\nx < y && z\n```", "## 제목", "> 첫 줄\n> 둘째 줄",
    "> 가\n\n> 나", "- a\n* b", "[t](https://x.y/?a=1&b=2)", "[t](javascript:alert(1))", "[m](mailto:a@b.c)",
    "**a [b** c](https://u)", "```ts\nconst a = 1 <\n", "", "안녕하세요. 오늘은 맑음!",
    "*_**_*", "**_*~~`", "__**__**", "*a **b* c**", "[a](https://x) [b](javascript:x) [c](<script>)",
    "`unclosed code", "```\n```\n```", "> **quote\n>   still** open",
    "<b>raw html</b> & <script>alert(1)</script>", "# **heading** with `code` & [link](https://a.b/?x=1&y=<2>)",
    "- *item_one\n- item_two*", "~~a **b~~ c**", "&amp; already &lt;escaped&gt;",
  ];
  it.each(tricky)("%j", (input) => {
    expect(() => assertTelegramHtml(md(input))).not.toThrow();
  });

  it("이미 이스케이프된 문자열은 다시 이스케이프한다 — 원문 글자가 그대로 보여야 한다", () => {
    expect(md("&amp; already &lt;escaped&gt;")).toBe("&amp;amp; already &amp;lt;escaped&amp;gt;");
  });
});

describe("convertMarkdownToTelegramHtml — 안전망 되돌림을 돌려준다 (T-1398)", () => {
  it("T-1398 C2 markdownToTelegramHtml 은 convert 의 html 과 같다", () => {
    for (const x of [BOLD_QUOTED_REPLY, "**굵게** `a<b`", "[링크](https://u)", "| a | b |\n|---|---|\n| 1 | 2 |", CROSSED_EMPHASIS]) {
      expect(md(x)).toBe(convert(x).html);
    }
  });

  it("T-1398 C3 근거 원문 전체는 서식을 지키고 별표가 남지 않는다", () => {
    const out = convert(BOLD_QUOTED_REPLY);
    expect(out.formatting).toBe("kept");
    expect(out.html).toContain(BOLD_QUOTED_HTML);
    expect(out.html.match(/<b>[^<]*:<\/b>/g)).toHaveLength(3);
    expect(out.html).not.toContain("**");
    assertTelegramHtml(out.html);
  });

  it("T-1398 C4 근거 원문의 접두는 던지지 않고, 첫 닫는 ** 가 들어온 뒤로는 첫 줄에 별표가 없다", () => {
    const firstClose = BOLD_QUOTED_REPLY.indexOf("**입니다") + 2;
    for (let n = 1; n <= BOLD_QUOTED_REPLY.length; n += 7) {
      const out = convert(BOLD_QUOTED_REPLY.slice(0, n));
      assertTelegramHtml(out.html);
      if (n >= firstClose) expect(out.html.split("\n")[0]).not.toContain("**");
    }
  });

  it("T-1398 C5 태그 짝이 엇갈리면 dropped 와 이스케이프한 원문", () => {
    expect(convert(CROSSED_EMPHASIS)).toEqual({ html: escapeTelegramHtml(CROSSED_EMPHASIS), formatting: "dropped" });
  });

  it("T-1398 C6 서식 없는 평문도 kept 다 — 붙일 서식이 없을 뿐 버린 것이 아니다", () => {
    expect(convert("그냥 평문 a < b").formatting).toBe("kept");
    expect(convert("**굵게** 문장").formatting).toBe("kept");
  });

  it("T-1398 C7 같은 입력은 같은 결과", () => {
    expect(convert(BOLD_QUOTED_REPLY)).toEqual(convert(BOLD_QUOTED_REPLY));
    expect(convert(CROSSED_EMPHASIS)).toEqual(convert(CROSSED_EMPHASIS));
  });
});

describe("T-1969 번호 줄·가로줄", () => {
  const html = md;
  it("H-R1·H-R2 가로줄은 고정 폭 선 한 줄, <hr> 없음", () => {
    expect(html("---")).toBe("──────────");
    expect(html("앞\n\n* * *\n\n뒤")).toBe("앞\n\n──────────\n\n뒤");
    expect(html("---")).not.toContain("<hr");
  });
  it("N-01~N-03 번호 줄은 번호 그대로, 들여쓰기 유지, 1) 은 1. 로", () => {
    expect(html("1. 가\n2. 나")).toBe("1. 가\n2. 나");
    expect(html("  1. 가")).toBe("  1. 가");
    expect(html("1) 가")).toBe("1. 가");
    expect(html("1. 가\n3. 나")).toBe("1. 가\n3. 나");
  });
  it("N-04 번호 줄 안 인라인은 기존 규칙", () => {
    expect(html("1. a<b & **c**")).toBe("1. a&lt;b &amp; <b>c</b>");
  });
  it("N-06 번호 줄이 아닌 것은 그대로", () => {
    expect(html("1.가")).toBe("1.가");
    expect(html("1.5 배")).toBe("1.5 배");
  });
  it("H-S1 가로줄·번호 줄이 든 답도 포맷이 유지된다", () => {
    expect(convert("**a**\n---\n1. b").formatting).toBe("kept");
  });
});
