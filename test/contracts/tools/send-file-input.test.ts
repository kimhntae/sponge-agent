/** T-1863 — `send_file` input: the schema (caption limit, closed object) and the exactly-one rule of the parser. */
import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import {
  SEND_FILE_CAPTION_MAX,
  SendFileInputSchema,
  parseSendFileInput,
} from "../../../src/contracts/tools/send-file-input.js";

describe("T1863 send_file 입력", () => {
  it("T1863 C4 caption 은 1024 자까지", () => {
    expect(SEND_FILE_CAPTION_MAX).toBe(1024);
    expect(Value.Check(SendFileInputSchema, { path: "a", caption: "x".repeat(1024) })).toBe(true);
    expect(Value.Check(SendFileInputSchema, { path: "a", caption: "x".repeat(1025) })).toBe(false);
  });

  it("T1863 I1 모르는 필드는 거부", () => {
    expect(Value.Check(SendFileInputSchema, { path: "a", chat_id: 1 })).toBe(false);
  });

  it("T1863 I2 path 하나 → 경로 출처, last_screenshot 하나 → 화면 출처", () => {
    expect(parseSendFileInput({ path: "a.txt", caption: "c" })).toEqual({ ok: true, value: { source: { kind: "path", path: "a.txt" }, caption: "c" } });
    expect(parseSendFileInput({ last_screenshot: true })).toEqual({ ok: true, value: { source: { kind: "last-screenshot" } } });
    expect(parseSendFileInput({ path: "a.txt", last_screenshot: false })).toEqual({ ok: true, value: { source: { kind: "path", path: "a.txt" } } });
  });

  it("T1863 I3 둘 다·둘 다 없음은 거부", () => {
    expect(parseSendFileInput({}).ok).toBe(false);
    expect(parseSendFileInput({ last_screenshot: false }).ok).toBe(false);
    expect(parseSendFileInput({ path: "a", last_screenshot: true }).ok).toBe(false);
  });
});
