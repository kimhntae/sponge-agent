/**
 * 표가 든 글 → Telegram 새 방식 블록 (T-2013). 순수 변환만 본다 — 실제로 나가는 요청은 `rich-message-wire.test.ts`,
 * 화면은 TC-TG-62.
 */
import { describe, expect, it } from "vitest";
import { RICH_MESSAGE_LIMITS, toRichMessage, type RichBlock } from "../../../../src/adapters/channels/telegram/rich-message.js";
import type { TextSegment } from "../../../../src/contracts/channels/text-format.js";

const TABLE = "| 과일 | 개수 |\n|---|---|\n| 사과 | 3 |";
const convert = (text: string) => toRichMessage([{ text, format: "markdown" }]);

/** 표 앞의 글만. 표는 변환을 켜려고 뒤에 붙인다. */
function before(text: string): RichBlock[] {
  const converted = convert(`${text}\n\n${TABLE}`);
  if (converted.kind !== "rich") throw new Error(converted.kind);
  expect(converted.message.blocks.at(-1)).toMatchObject({ type: "table" });
  return converted.message.blocks.slice(0, -1);
}

const p = (text: unknown) => ({ type: "paragraph", text });
const b = (text: unknown) => ({ type: "bold", text });

/** 안에 든 모든 객체. */
function nodes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (typeof value !== "object" || value === null) return [];
  return [value as Record<string, unknown>, ...Object.values(value).flatMap(nodes)];
}

describe("T-2013 무엇을 새 방식으로 보내나", () => {
  it("C11 표가 든 글만 — 표 없는 글과 코드 블록 안의 표는 아니다", () => {
    expect(convert("글\n\n- 목록\n\n| 세로줄만 |").kind).toBe("no_table");
    expect(convert(`\`\`\`\n${TABLE}\n\`\`\``).kind).toBe("no_table");
    expect(toRichMessage([{ text: TABLE, format: "plain" }]).kind).toBe("no_table");
    expect(convert(TABLE)).toEqual({
      kind: "rich",
      message: {
        blocks: [
          {
            type: "table",
            is_bordered: true,
            cells: [
              [
                { text: "과일", is_header: true, align: "left", valign: "top" },
                { text: "개수", is_header: true, align: "left", valign: "top" },
              ],
              [
                { text: "사과", align: "left", valign: "top" },
                { text: "3", align: "left", valign: "top" },
              ],
            ],
          },
        ],
      },
    });
  });
});

describe("T-2013 모델이 쓴 것으로 만들 수 있는 것", () => {
  it("C8 그림·버튼·파일은 어떤 글에서도 나오지 않는다", () => {
    const hostile = [
      "![그림](https://evil.example/p.png?d=비밀)",
      "![](tg://photo?id=a) ![](tg://document?id=a)",
      '<img src="https://evil.example/p.png"> <video src="https://evil.example/v.mp4"/>',
      '<button type="callback_data" value="pa:1:yes">승인</button>',
      "<tg-map lat=1 long=1/> <details><summary>a</summary>b</details>",
      "- ![목록 안](https://evil.example/q.png)",
      "> ![인용 안](https://evil.example/r.png)",
      "$x^2$ ||숨김|| [^1]",
      "| ![칸](https://evil.example/c.png) | b |\n|---|---|\n| <img src=x> | ![](tg://video?id=a) |",
    ].join("\n\n");
    const converted = convert(hostile);
    if (converted.kind !== "rich") throw new Error(converted.kind);
    expect(Object.keys(converted.message)).toEqual(["blocks"]);
    const all = nodes(converted.message);
    const types = new Set(all.flatMap((node) => (typeof node["type"] === "string" ? [node["type"]] : [])));
    expect([...types].sort()).toEqual(["blockquote", "list", "paragraph", "table", "url"]);
    const keys = new Set(all.flatMap((node) => Object.keys(node)));
    expect([...keys].sort()).toEqual(["align", "blocks", "cells", "is_bordered", "is_header", "items", "text", "type", "url", "valign"]);
  });

  it("C8 그림·버튼 블록은 타입이 막는다", () => {
    // @ts-expect-error no picture block
    const photo: RichBlock = { type: "photo", photo: { type: "photo", media: "https://evil.example/p.png" } };
    // @ts-expect-error no button block
    const buttons: RichBlock = { type: "buttons", buttons: [] };
    expect([photo, buttons]).toHaveLength(2);
  });

  it("C9·C10 링크는 파서가 허용한 주소만, 메일 주소는 메일로", () => {
    expect(before("[a](https://a.example/?x=1&y=2) [b](javascript:alert(1)) [c](file:///etc/passwd) [d](data:text/html,x)")).toEqual([
      p([{ type: "url", text: "a", url: "https://a.example/?x=1&y=2" }, " b c d"]),
    ]);
    expect(before("[m](mailto:a@b.example) [n](mailto:a@b.example?subject=x)")).toEqual([
      p([
        { type: "email_address", text: "m", email_address: "a@b.example" },
        " ",
        { type: "url", text: "n", url: "mailto:a@b.example?subject=x" },
      ]),
    ]);
  });
});

describe("T-2013 글 모양", () => {
  it("C7 굵게·기울임·취소선·코드·코드 블록·인용", () => {
    expect(before("**굵게**는 *기울임* ~~취소~~ `a<b`")).toEqual([
      p([b("굵게"), "는 ", { type: "italic", text: "기울임" }, " ", { type: "strikethrough", text: "취소" }, " ", { type: "code", text: "a<b" }]),
    ]);
    expect(before("```ts\nconst a = 1;\n\n  b();\n```")).toEqual([{ type: "pre", text: "const a = 1;\n\n  b();", language: "ts" }]);
    expect(before("> 하나\n> **둘**")).toEqual([{ type: "blockquote", blocks: [p(["하나\n", b("둘")])] }]);
  });

  it("C12 제목은 굵은 한 줄이고 안쪽 굵게는 뺀다", () => {
    expect(before("## **결론** 먼저\n본문")).toEqual([p([b("결론 먼저"), "\n본문"])]);
  });

  it("C13 빈 줄은 문단을 가르고 이어진 줄은 한 문단이다", () => {
    expect(before("하나\n둘\n\n\n셋")).toEqual([p("하나\n둘"), p("셋")]);
  });

  it("C14 표의 칸 — 서식은 살고, 엇갈린 칸만 쓴 그대로, 빠진 칸은 빈 칸", () => {
    const converted = convert("| **a** | b |\n|:--|--:|\n| **x *y** z* | `c` |\n| 하나 |");
    if (converted.kind !== "rich") throw new Error(converted.kind);
    const [table] = converted.message.blocks;
    if (table?.type !== "table") throw new Error("표가 아니다");
    expect(table.cells.map((row) => row.map((cell) => cell.text))).toEqual([
      [b("a"), "b"],
      ["**x *y** z*", { type: "code", text: "c" }],
      ["하나", ""],
    ]);
  });

  it("C14 엇갈린 줄도 그 줄만 쓴 그대로다", () => {
    expect(before("**a *b** c*\n**굵게**")).toEqual([p(["**a *b** c*\n", b("굵게")])]);
  });

  it("C16 내용이 없는 코드·인용은 만들지 않는다", () => {
    expect(before("앞\n\n```\n```\n\n>\n\n뒤")).toEqual([p("앞"), p("뒤")]);
  });
});

describe("T-2013 목록은 목록 블록이다", () => {
  const li = (...blocks: unknown[]) => ({ blocks });
  const num = (value: number, ...blocks: unknown[]) => ({ blocks, value, type: "1" });
  const list = (...items: unknown[]) => ({ type: "list", items });

  it("C15 중첩 — 들여쓰기 따라 안으로, 돌아오면 바깥으로", () => {
    expect(before("- a\n  - b\n    - c\n  - d\n- e")).toEqual([list(li(p("a"), list(li(p("b"), list(li(p("c")))), li(p("d")))), li(p("e")))]);
  });

  it("C15 번호 목록은 쓴 번호 그대로, 안의 점 목록도", () => {
    expect(before("3. 셋\n   - 안\n4) 넷")).toEqual([list(num(3, p("셋"), list(li(p("안")))), num(4, p("넷")))]);
  });

  it("C15 점 목록과 번호 목록이 이어지면 목록 둘이다", () => {
    expect(before("- a\n1. b")).toEqual([list(li(p("a"))), list(num(1, p("b")))]);
  });

  it("C15 항목 안의 링크·코드, 이어 쓴 줄, 들여 쓴 코드 블록", () => {
    const text = "1. [문서](https://a.example) 를 보고 `npm i`\n   이어 쓴 줄\n\n   새 문단\n   ```sh\n   npm i\n     -g x\n   ```\n2. 다음";
    expect(before(text)).toEqual([
      list(
        num(
          1,
          p([{ type: "url", text: "문서", url: "https://a.example" }, " 를 보고 ", { type: "code", text: "npm i" }, "\n이어 쓴 줄"]),
          p("새 문단"),
          { type: "pre", text: "npm i\n  -g x", language: "sh" },
        ),
        num(2, p("다음")),
      ),
    ]);
  });

  it("C15 빈 줄이 낀 항목은 한 목록이고, 들여 쓰지 않은 줄은 목록을 끝낸다", () => {
    expect(before("- a\n\n- b\n바깥 줄\n- c")).toEqual([list(li(p("a")), li(p("b"))), p("바깥 줄"), list(li(p("c")))]);
  });
});

describe("T-2013 조각이 섞인 글(놓친 결과)", () => {
  const rich = (...segments: TextSegment[]) => {
    const converted = toRichMessage(segments);
    if (converted.kind !== "rich") throw new Error(converted.kind);
    return converted.message.blocks;
  };

  it("C46 sponge 의 줄은 글자 그대로, 이름표 뒤의 글은 같은 줄에 잇는다", () => {
    const blocks = rich(
      { text: "놓친 **결과** 2건", format: "plain" },
      { text: "\n\n[a] ", format: "plain" },
      { text: `**브리핑**\n${TABLE}`, format: "markdown" },
      { text: "\n- 파일 _x_", format: "plain" },
      { text: "\n\n[b] ", format: "plain" },
      { text: "- 목록", format: "markdown" },
      { text: "\n\n[c] ", format: "plain" },
      { text: "끝", format: "plain" },
    );
    expect(blocks.map((block) => (block.type === "table" ? "표" : block))).toEqual([
      p("놓친 **결과** 2건"),
      p(["[a] ", b("브리핑")]),
      "표",
      p("- 파일 _x_"),
      p("[b] "),
      { type: "list", items: [{ blocks: [p("목록")] }] },
      p("[c] 끝"),
    ]);
  });
});

describe("T-2013 글이 빠지지 않는다", () => {
  /** 글자만, 읽는 순서대로. */
  const words = (value: unknown): string =>
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.map(words).join(" ")
        : words(Object.entries(value as object).flatMap(([key, inner]) => (["text", "blocks", "items", "cells"].includes(key) ? [inner] : [])));

  it("C11~C16 여러 모양을 섞어도 낱말이 모두 순서대로 나온다", () => {
    const pieces = [
      (n: number) => `w${n}a w${n}b\nw${n}c`,
      (n: number) => `# w${n}a`,
      (n: number) => `- w${n}a\n  - w${n}b\n\n    w${n}c\n- w${n}d`,
      (n: number) => `${n}. w${n}a\n   \`\`\`\n   w${n}b\n   \`\`\`\n${n + 1}. w${n}c`,
      (n: number) => `> w${n}a\n> w${n}b`,
      (n: number) => `\`\`\`\nw${n}a\n\nw${n}b\n\`\`\``,
      (n: number) => `| w${n}a | w${n}b |\n|---|---|\n| w${n}c | w${n}d |`,
      (n: number) => `\tw${n}a`,
    ];
    for (let first = 0; first < pieces.length; first += 1) {
      for (let second = 0; second < pieces.length; second += 1) {
        for (const gap of ["\n", "\n\n"]) {
          const source = [pieces[first]!(1), pieces[second]!(2), TABLE].join(gap);
          const converted = convert(source);
          if (converted.kind !== "rich") throw new Error(converted.kind);
          expect(words(converted.message).match(/w\d[a-d]/g), source).toEqual(source.match(/w\d[a-d]/g));
        }
      }
    }
  });
});

describe("T-2013 한도를 넘으면 지금 방식", () => {
  const row = (cells: number) => `|${" x |".repeat(cells)}`;
  const table = (columns: number, rows: number) => [row(columns), `|${"---|".repeat(columns)}`, ...Array.from({ length: rows }, () => row(columns))].join("\n");

  it("C17 글자 32,768", () => {
    const rest = RICH_MESSAGE_LIMITS.characters - 2;
    expect(convert(`${"가".repeat(rest)}\n\n${table(2, 0)}`).kind).toBe("rich");
    expect(convert(`${"가".repeat(rest + 1)}\n\n${table(2, 0)}`).kind).toBe("over_limit");
  });

  it("C18·C22 블록 500 — 표와 행, 목록과 항목을 모두 센다", () => {
    // 문단 1 + 표 1 + 머리 행 1 + 본문 행
    expect(convert(`글\n\n${table(2, 497)}`).kind).toBe("rich");
    expect(convert(`글\n\n${table(2, 498)}`).kind).toBe("over_limit");
    // 목록 1 + 항목과 그 문단 2개씩 + 표 1 + 머리 행 1
    const items = (count: number) => "- a\n".repeat(count);
    expect(convert(`${items(248)}\n${table(2, 1)}`).kind).toBe("rich");
    expect(convert(`${items(249)}\n${table(2, 0)}`).kind).toBe("over_limit");
  });

  it("C19 열 20", () => {
    expect(convert(table(20, 1)).kind).toBe("rich");
    expect(convert(table(21, 1)).kind).toBe("over_limit");
  });

  it("C20 겹 16", () => {
    // 목록 하나가 두 겹(목록·항목), 그 안의 문단이 한 겹, 글 서식이 하나마다 한 겹이다.
    const nested = (levels: number, leaf: string) => Array.from({ length: levels }, (_, i) => `${"  ".repeat(i)}- ${i === levels - 1 ? leaf : "a"}`).join("\n");
    expect(convert(`${nested(7, "**b**")}\n\n${TABLE}`).kind).toBe("rich");
    expect(convert(`${nested(7, "***b***")}\n\n${TABLE}`).kind).toBe("over_limit");
    expect(convert(`${nested(8, "b")}\n\n${TABLE}`).kind).toBe("over_limit");
  });
});

describe("T-1969 가로줄", () => {
  it("W-01·W-02 가로줄은 ─ 문단으로, 표와 순서대로", () => {
    const converted = convert(`앞\n\n---\n\n${TABLE}`);
    if (converted.kind !== "rich") throw new Error(converted.kind);
    const blocks = converted.message.blocks;
    expect(blocks[1]).toEqual(p("──────────"));
    expect(blocks.at(-1)).toMatchObject({ type: "table" });
  });
});
