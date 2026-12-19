/**
 * T-1737 — `sessions.json` 의 판 표지 `$version`: 읽기만, 없으면 1, 더 높으면 newer(읽기 전용·좌석 판정 안 함).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSessionStoreFile } from "../../../src/contracts/sessions/session-store-file.js";
import { SessionStoreFiles } from "../../../src/platform/config/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const A = { sessionId: "s1", updatedAt: 1 };
const B = { sessionId: "s2", updatedAt: 2, seenAt: 3 };

describe("parseSessionStoreFile — 판 표지 (T-1737)", () => {
  it("T-1737 SF1 표지 없는 지금 모양은 엔트리 그대로", () => {
    expect(parseSessionStoreFile({ a: A, b: B })).toEqual({ entries: { a: A, b: B }, rejectedKeys: [] });
  });

  it("T-1737 SF2 $version:1 은 엔트리가 아니다", () => {
    const parsed = parseSessionStoreFile({ $version: 1, a: A, b: B });
    expect(parsed).toEqual({ entries: { a: A, b: B }, rejectedKeys: [] });
  });

  it("T-1737 SF3 $version:2 는 판 newer, 엔트리 없음", () => {
    expect(parseSessionStoreFile({ $version: 2, a: A })).toEqual({
      entries: {},
      rejectedKeys: [],
      newer: { kind: "version", found: 2, known: 1 },
    });
  });

  it.each([[0], ["1"], [null]])("T-1737 SF4 $version 이 %j 이면 깨진 파일(null)", (marker) => {
    expect(parseSessionStoreFile({ $version: marker, a: A })).toBeNull();
  });

  it("T-1737 SF5 $version:1 + 맞지 않는 엔트리는 그 키만 거른다(T-1636 그대로)", () => {
    expect(parseSessionStoreFile({ $version: 1, a: A, bad: { sessionId: 3 } })).toEqual({
      entries: { a: A },
      rejectedKeys: ["bad"],
    });
  });

  it.each([[[]], ["x"], [null], [3]])("T-1737 SF6 최상위가 객체가 아니면(%j) null", (raw) => {
    expect(parseSessionStoreFile(raw)).toBeNull();
  });

  it("T-1737 SF7 더 새 판 파일의 엔트리는 이 빌드 스키마로 판정하지 않는다", () => {
    const parsed = parseSessionStoreFile({ $version: 3, a: A, bad: { x: 1 } });
    expect(parsed?.entries).toEqual({});
    expect(parsed?.rejectedKeys).toEqual([]);
  });
});

describe("SessionStoreFiles — 판 표지 (T-1737)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-sessions-version-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const storeWith = (content: unknown): string => {
    const storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(storePath, JSON.stringify(content));
    return storePath;
  };

  it("T-1737 SF8 더 새 판 파일은 쓰기를 newer_format 으로 거부하고 사본을 만들지 않는다", async () => {
    const storePath = storeWith({ $version: 2, a: A });
    const before = fs.readFileSync(storePath, "utf-8");
    const files = new SessionStoreFiles();
    const logger = new InMemoryStructuredLogger();
    expect(files.read(storePath, logger)).toEqual({});
    await expect(files.update(storePath, (store) => void (store.b = B))).rejects.toMatchObject({ reason: "newer_format" });
    expect(logger.snapshot().filter((e) => e.event === "session-store.newer-format")).toHaveLength(1);
    expect(fs.readFileSync(storePath, "utf-8")).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["sessions.json"]);
  });

  it("T-1737 SF9 $version:1 파일을 갱신하면 좌석은 남고 표지는 엔트리로 들어가지 않는다", async () => {
    const storePath = storeWith({ $version: 1, a: A });
    const files = new SessionStoreFiles();
    await files.update(storePath, (store) => void (store.b = B));
    const written = JSON.parse(fs.readFileSync(storePath, "utf-8")) as Record<string, unknown>;
    expect(written).toEqual({ a: A, b: B });
    expect(fs.readdirSync(dir)).toEqual(["sessions.json"]);
  });

  it("T-1737 SF10 표지 없는 파일은 갱신 뒤 다시 읽어도 같은 좌석", async () => {
    const storePath = storeWith({ a: A });
    await new SessionStoreFiles().update(storePath, (store) => void (store.b = B));
    expect(new SessionStoreFiles().read(storePath)).toEqual({ a: A, b: B });
  });
});
