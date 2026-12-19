import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { MissedNotificationSchema } from "../../../src/contracts/gateway/missed-notifications.js";
import { HeldFileSchema, MissedInboxFileSchema, missedNotificationsFormat } from "../../../src/contracts/projects/missed-inbox-file.js";
import { knownVersionOf } from "../../../src/contracts/persisted-format.js";

const item = { kind: "cronResult" as const, sessionKey: "project:p1:cli:main", text: "결과", ts: 1 };
const file = { path: "/tmp/p1/report.pdf", name: "report.pdf", kind: "document" as const };

describe("보관함 파일 형식 — 보관한 파일 경로 (T-1914)", () => {
  it("T1914 H1 칸 없는 옛 항목은 version 없음·version 1 모두 그대로 읽힌다", () => {
    expect(Value.Check(MissedInboxFileSchema, { items: [item], dropped: 0 })).toBe(true);
    expect(Value.Check(MissedInboxFileSchema, { version: 1, items: [item], dropped: 0 })).toBe(true);
  });

  it("T1914 H2 항목에 files(caption 포함)가 있어도 읽힌다", () => {
    const withFiles = { ...item, files: [file, { ...file, path: "/tmp/p1/shot.png", name: "shot.png", kind: "photo", caption: "화면" }] };
    expect(Value.Check(MissedInboxFileSchema, { items: [withFiles], dropped: 0 })).toBe(true);
  });

  it("T1914 H3 빈 files 는 받지 않는다 — 파일이 없으면 칸이 없다", () => {
    expect(Value.Check(MissedInboxFileSchema, { items: [{ ...item, files: [] }], dropped: 0 })).toBe(false);
  });

  it("T1914 H4 보관한 파일에 모르는 칸이나 정해진 값 밖의 kind 는 받지 않는다", () => {
    expect(Value.Check(HeldFileSchema, { ...file, extra: 1 })).toBe(false);
    expect(Value.Check(HeldFileSchema, { ...file, kind: "video" })).toBe(false);
    expect(Value.Check(MissedInboxFileSchema, { items: [{ ...item, files: [{ ...file, kind: "video" }] }], dropped: 0 })).toBe(false);
  });

  it("T1914 H5 files 가 든 항목은 wire 항목 스키마에 맞지 않는다 — 옛 빌드는 모르는 칸으로 본다", () => {
    expect(Value.Check(MissedNotificationSchema, { ...item, files: [file] })).toBe(false);
    expect(Value.Check(MissedNotificationSchema, item)).toBe(true);
  });
});

describe("보관함 파일 형식 — 모델이 쓴 글 표시 (T-2014)", () => {
  it("T-2014 A1 A2 표시 없는 옛 항목은 그대로 읽히고, 표시는 markdown 하나뿐이다", () => {
    const file = (extra: object, version?: object) => ({ ...version, items: [{ ...item, ...extra }], dropped: 0 });
    expect(missedNotificationsFormat.parse(file({}))).toEqual({ ok: true, value: { items: [item], dropped: 0 } });
    expect(missedNotificationsFormat.parse(file({}, { version: 1 }))).toEqual({ ok: true, value: { items: [item], dropped: 0 } });
    expect(Value.Check(MissedInboxFileSchema, file({ format: "markdown" }))).toBe(true);
    expect(Value.Check(MissedInboxFileSchema, file({ format: "html" }))).toBe(false);
  });

  it("T-2014 A3 A5 표시가 든 항목은 wire 항목이 아니다 — 응답에 싣기 전에 떼야 한다", () => {
    expect(knownVersionOf(MissedInboxFileSchema)).toBe(1);
    expect(Value.Check(MissedNotificationSchema, { ...item, format: "markdown" })).toBe(false);
  });
});
