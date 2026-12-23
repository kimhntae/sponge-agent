import { describe, it, expect, vi } from "vitest";
import { TOOL_RESULT_TEXT_MAX_CHARS, truncateToolResult } from "../../../../src/adapters/providers/_common/tool-result-truncator.js";
import type { StructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { bareToolName, renderToolNames } from "../../../../src/core/tools/tool-name-placeholder.js";

function makeLogger(): StructuredLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as StructuredLogger;
}

describe("truncateToolResult", () => {
  it("limit 미초과 시 원본 반환", () => {
    const content = "a".repeat(1_000);
    expect(truncateToolResult(content, "bash")).toBe(content);
  });

  it("bash tool: 100k 초과 시 truncate + head/tail 구조 보존", () => {
    const head = "h".repeat(60_000);
    const middle = "m".repeat(20_000);
    const tail = "t".repeat(40_000);
    const content = head + middle + tail; // 120k
    const logger = makeLogger();
    const result = truncateToolResult(content, "bash", logger);

    expect(result).toContain("chars omitted");
    expect(result.startsWith(head)).toBe(true);
    expect(result.endsWith(tail)).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "tool_result_truncated",
      expect.objectContaining({ toolName: "bash", originalSize: 120_000, limit: 100_000 }),
    );
  });

  it("web_fetch tool: 200k 초과 시 truncate", () => {
    const content = "w".repeat(250_000);
    const logger = makeLogger();
    const result = truncateToolResult(content, "web_fetch", logger);

    expect(result).toContain("chars omitted");
    expect(logger.warn).toHaveBeenCalledWith(
      "tool_result_truncated",
      expect.objectContaining({ toolName: "web_fetch", limit: 200_000 }),
    );
  });

  it("미등록 tool name: DEFAULT_TOOL_RESULT_LIMIT(200k) 적용", () => {
    const content = "x".repeat(250_000);
    const logger = makeLogger();
    const result = truncateToolResult(content, "unknown_tool", logger);

    expect(result).toContain("chars omitted");
    expect(logger.warn).toHaveBeenCalledWith(
      "tool_result_truncated",
      expect.objectContaining({ limit: 200_000 }),
    );
  });

  it("truncate 미발생 시 logger.warn 미호출", () => {
    const logger = makeLogger();
    truncateToolResult("short content", "bash", logger);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("logger 없어도 정상 동작 (no-op)", () => {
    const content = "z".repeat(120_000);
    expect(() => truncateToolResult(content, "bash")).not.toThrow();
    expect(truncateToolResult(content, "bash")).toContain("chars omitted");
  });
});

describe("truncateToolResult — 참조 없음은 지금 방식 (T-1933)", () => {
  it("F4 참조가 없으면 bash 150,000자는 100,000자 상한의 앞 60%+뒤 40%, web 50,000자는 그대로 — 8,000자 상한·꼬리 없음", () => {
    const bash = "b".repeat(150_000);
    const cut = truncateToolResult(bash, "bash");
    expect(cut.startsWith("b".repeat(60_000) + "\n… [50000 chars omitted] …\n")).toBe(true);
    expect(cut.endsWith("\n" + "b".repeat(40_000))).toBe(true);
    expect(cut).not.toContain("tool_output");
    const web = "w".repeat(50_000);
    expect(truncateToolResult(web, "web_fetch")).toBe(web);
  });
});

/**
 * T-1957 — 크기 인자가 있는 도구(`sizedByArgument`)는 이번 턴 8,000자 상한을 받지 않고 도구별 절대 상한만 받는다.
 * 자르는 모양은 T-1956 이 정한다 — 참조가 있으면 앞 60%·가운데 표시·뒤 40%, 없으면 앞·뒤.
 */
describe("truncateToolResult — 크기 인자 도구는 8,000자 상한에서 빠진다 (T-1957)", () => {
  const recorded = { ref: "abcd1234#3", naming: bareToolName };
  const gapLine = (omitted: number, total: number, offset: number): string =>
    renderToolNames(
      fillTemplate(MODEL_COPY.messages.toolHistory.gap, { omitted, total, ref: "abcd1234#3", offset }),
      bareToolName,
    );

  it("T1 크기 인자 도구 20,000자 + 참조는 그대로, 꼬리·로그 없음", () => {
    const content = "w".repeat(20_000);
    const logger = makeLogger();
    expect(truncateToolResult(content, "web_fetch", logger, recorded, true)).toBe(content);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("T2 크기 인자 도구는 8,001자도 200,000자 정확히도 그대로", () => {
    for (const n of [8_001, 200_000]) {
      const content = "w".repeat(n);
      expect(truncateToolResult(content, "web_fetch", undefined, recorded, true)).toBe(content);
    }
  });

  it("T3 크기 인자 없는 도구(bash)는 참조가 있으면 8,000자를 앞 4,800·가운데 표시·뒤 3,200 으로 (T-1956)", () => {
    const content = "b".repeat(20_000);
    expect(truncateToolResult(content, "bash", undefined, recorded)).toBe(
      "b".repeat(4_800) + "\n" + gapLine(12_000, 20_000, 4_800) + "\n" + "b".repeat(3_200),
    );
  });

  it("T4 크기 인자 도구 250,000자 + 참조는 200,000자 상한을 앞 120,000·가운데 표시·뒤 80,000 으로, 같은 자르기 로그 (T-1956)", () => {
    const content = "w".repeat(250_000);
    const logger = makeLogger();
    expect(truncateToolResult(content, "web_fetch", logger, recorded, true)).toBe(
      "w".repeat(120_000) + "\n" + gapLine(50_000, 250_000, 120_000) + "\n" + "w".repeat(80_000),
    );
    expect(logger.info).toHaveBeenCalledWith(
      "tool_result_truncated",
      expect.objectContaining({ toolName: "web_fetch", originalSize: 250_000, limit: 200_000, ref: "abcd1234#3" }),
    );
  });

  it("T5 참조가 없으면 크기 인자 도구도 지금처럼 앞 60%·뒤 40%", () => {
    const content = "w".repeat(250_000);
    const cut = truncateToolResult(content, "web_fetch", undefined, undefined, true);
    expect(cut.startsWith("w".repeat(120_000) + "\n… [50000 chars omitted] …\n")).toBe(true);
    expect(cut.endsWith("\n" + "w".repeat(80_000))).toBe(true);
  });

  it("T6 tool_output 은 크기 인자 여부와 무관하게 참조가 있어도 자르지 않는다", () => {
    const content = "z".repeat(20_000);
    expect(truncateToolResult(content, "tool_output", undefined, recorded, true)).toBe(content);
    expect(truncateToolResult(content, "tool_output", undefined, recorded, false)).toBe(content);
  });
});

/**
 * T-1956 — 참조가 있어도 상한을 앞 60%(`HEAD_RATIO`)·뒤 40%로 남기고, 가운데 표시(`toolHistory.gap`)에 빠진 구간의
 * 글자 수·전체 길이·ref·offset 을 적는다. 결과 끝에 붙는 것(bash 의 stderr·exit code 등)이 모델에게 보인다.
 */
describe("truncateToolResult — 참조 있으면 앞 60%·뒤 40% + 가운데 표시 (T-1956)", () => {
  const REF = "abcd1234#3";
  const recorded = { ref: REF, naming: bareToolName };
  const gapLine = (omitted: number, total: number, offset: number, naming = bareToolName): string =>
    renderToolNames(fillTemplate(MODEL_COPY.messages.toolHistory.gap, { omitted, total, ref: REF, offset }), naming);
  /** Splits a cut result around its gap line; the gap line has no newline of its own. */
  const split = (cut: string, gap: string): { head: string; tail: string } => {
    const at = cut.indexOf("\n" + gap + "\n");
    expect(at).toBeGreaterThanOrEqual(0);
    return { head: cut.slice(0, at), tail: cut.slice(at + gap.length + 2) };
  };
  const failedBash = (): string => {
    const body = Array.from({ length: 1_800 }, (_, i) => `${String(i + 1).padStart(4, "0")} ${String((i * 7919) % 1_000_000).padStart(6, "0")}`).join("\n");
    const stderr = "Traceback (most recent call last):\nModuleNotFoundError: No module named 'nope'";
    const content = `${body}\n${stderr}\n`;
    const pad = 22_778 - content.length - "exit code 1".length;
    return content + "#".repeat(pad) + "exit code 1";
  };

  it("G1 실패한 bash 22,778자: 앞 4,800·가운데 표시·뒤 3,200, 끝의 exit code·stderr 가 남는다", () => {
    const content = failedBash();
    expect(content.length).toBe(22_778);
    const gap = gapLine(14_778, 22_778, 4_800);
    const cut = truncateToolResult(content, "bash", undefined, recorded);
    expect(cut).toBe(content.slice(0, 4_800) + "\n" + gap + "\n" + content.slice(22_778 - 3_200));
    expect(cut.endsWith("exit code 1")).toBe(true);
    expect(cut).not.toContain("{{");
    for (const piece of [REF, "4800", "14778", "22778", "tool_output"]) expect(gap).toContain(piece);
  });

  it("G1b 실패한 bash 의 stderr 가 뒤 3,200자 안에 있으면 그대로 보인다", () => {
    const stderr = "ModuleNotFoundError: No module named 'nope'";
    const content = "o".repeat(20_000) + stderr + "\nexit code 1";
    const cut = truncateToolResult(content, "bash", undefined, recorded);
    expect(cut).toContain(stderr);
    expect(cut.endsWith("exit code 1")).toBe(true);
  });

  it("G2 앞 + 가운데 구간(offset·글자 수) + 뒤를 이으면 원문", () => {
    const content = failedBash();
    const gap = gapLine(14_778, 22_778, 4_800);
    const { head, tail } = split(truncateToolResult(content, "bash", undefined, recorded), gap);
    expect(head.length + tail.length).toBe(8_000);
    expect(head + content.slice(4_800, 4_800 + 14_778) + tail).toBe(content);
  });

  it("G3 크기 인자 도구도 상한 200,000자를 같은 모양으로: offset 120,000 · 빠진 50,000", () => {
    const content = Array.from({ length: 250_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const gap = gapLine(50_000, 250_000, 120_000);
    const { head, tail } = split(truncateToolResult(content, "web_fetch", undefined, recorded, true), gap);
    expect(head).toBe(content.slice(0, 120_000));
    expect(tail).toBe(content.slice(170_000));
  });

  it("G4 앞·뒤 경계가 대리쌍 가운데에 오면 쌍을 깨지 않고, 앞+뒤는 상한 이하, 구간은 그대로 이어진다", () => {
    const length = 20_000;
    const chars = Array.from({ length }, () => "a");
    const emoji = "\u{1F600}";
    // Head edge 4,800 splits the pair at 4,799–4,800, so the head keeps 4,799 and the end part starts at
    // length - 3,201, which splits the pair placed at length - 3,202 – length - 3,201.
    const content = (() => {
      const text = chars.join("");
      const tailEdge = length - 3_200;
      return text.slice(0, 4_799) + emoji + text.slice(4_801, tailEdge - 2) + emoji + text.slice(tailEdge);
    })();
    expect(content.length).toBe(length);
    const cut = truncateToolResult(content, "bash", undefined, recorded);
    const match = /\n(… \[(\d+) of 20000 chars omitted here[^\n]*offset (\d+)\] …)\n/.exec(cut);
    expect(match).not.toBeNull();
    const [, gap, omitted, offset] = match!;
    const { head, tail } = split(cut, gap!);
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(head)).toBe(false);
    expect(lone.test(tail)).toBe(false);
    expect(head.length + tail.length).toBeGreaterThanOrEqual(7_998);
    expect(head.length + tail.length).toBeLessThanOrEqual(8_000);
    expect(Number(offset)).toBe(head.length);
    expect(head + content.slice(Number(offset), Number(offset) + Number(omitted)) + tail).toBe(content);
  });

  it("G5 정확히 8,000자는 그대로, 8,001자는 빠진 1자 · offset 4,800", () => {
    const exact = "x".repeat(8_000);
    expect(truncateToolResult(exact, "bash", undefined, recorded)).toBe(exact);
    const over = "x".repeat(8_001);
    expect(truncateToolResult(over, "bash", undefined, recorded)).toBe(
      "x".repeat(4_800) + "\n" + gapLine(1, 8_001, 4_800) + "\n" + "x".repeat(3_200),
    );
  });

  it("G6 끝에 앞 턴 기록의 잘림 꼬리(toolHistory.cut)가 붙지 않는다", () => {
    const content = "c".repeat(20_000);
    const cutTail = renderToolNames(fillTemplate(MODEL_COPY.messages.toolHistory.cut, { total: 20_000, ref: REF }), bareToolName);
    expect(truncateToolResult(content, "bash", undefined, recorded)).not.toContain(cutTail);
  });

  it("G8 attempt 의 도구 이름으로 가운데 표시의 tool_output 을 채운다", () => {
    const naming = (name: string): string => `mcp__sponge__${name}`;
    const cut = truncateToolResult("n".repeat(20_000), "bash", undefined, { ref: REF, naming });
    expect(cut).toContain(gapLine(12_000, 20_000, 4_800, naming));
    expect(cut).toContain("mcp__sponge__tool_output");
  });
});

/** T-2193 — MCP 서버가 claude CLI 에 선언하는 값. 잘린 글이 이보다 길면 CLI 가 다시 파일로 뺀다. */
describe("TOOL_RESULT_TEXT_MAX_CHARS (T-2193)", () => {
  const huge = "h".repeat(10_000_000);
  const recorded = { ref: "abcd1234#99999", naming: (name: string): string => `mcp__sponge__${name}` };

  it.each([
    ["bash", false],
    ["web_fetch", true],
    ["unknown_tool", false],
  ])("C1 %s 의 잘린 글은 참조가 있든 없든 선언 값을 넘지 않는다", (tool, sized) => {
    for (const ref of [undefined, recorded]) {
      expect(truncateToolResult(huge, tool, undefined, ref, sized).length).toBeLessThanOrEqual(TOOL_RESULT_TEXT_MAX_CHARS);
    }
  });

  it("C1 선언 값을 지키려고 도구 한도보다 더 자르지 않는다", () => {
    expect(truncateToolResult(huge, "web_fetch", undefined, recorded, true).length).toBeGreaterThan(200_000);
    expect(truncateToolResult(huge, "web_fetch", undefined, undefined, true).length).toBeGreaterThan(200_000);
    expect(truncateToolResult(huge, "unknown_tool").length).toBeGreaterThan(200_000);
  });

  it("C4 값은 201,000 — CLI 기본 50,000 보다 크고 CLI 가 받는 최대 500,000 이하", () => {
    expect(TOOL_RESULT_TEXT_MAX_CHARS).toBe(201_000);
    expect(TOOL_RESULT_TEXT_MAX_CHARS).toBeLessThanOrEqual(500_000);
  });
});
