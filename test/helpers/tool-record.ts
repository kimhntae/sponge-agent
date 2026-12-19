import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";

const OPEN = `<tool_record>\n${MODEL_COPY.messages.toolRecord.note}\n\n`;
const CLOSE = "\n</tool_record>";

/** 사용자 메시지 하나를 사용자가 쓴 글과 그 끝에 붙은 도구 기록의 줄로 나눈다. 기록이 없으면 `lines` 는 빈 글. */
export function splitToolRecord(content: string): { readonly text: string; readonly lines: string } {
  const at = content.lastIndexOf(OPEN);
  if (at < 0 || !content.endsWith(CLOSE)) return { text: content, lines: "" };
  return { text: content.slice(0, at).replace(/\n\n$/, ""), lines: content.slice(at + OPEN.length, -CLOSE.length) };
}

/** 그 메시지의 도구 줄만. */
export const toolLinesOf = (message: { readonly content: string } | undefined): string => splitToolRecord(message?.content ?? "").lines;
