// 캐시 자체(만료·용량)는 cache.test.ts 가 본다.
import { describe, it, expect } from "vitest";
import {
  finiteNumber,
  cacheKeyOf,
  fitToLimit,
  WEB_CACHE_TTL_MINUTES_DEFAULT,
  WEB_TIMEOUT_SECONDS_DEFAULT,
  pickTimeoutSeconds,
  pickCacheTtlMs,
  isHtmlBody,
  readBodyText,
} from "../../../../src/adapters/tools/web/shared.js";

describe("캐시 키 정규화", () => {
  it("null 바이트 구분자로 parts 결합", () => {
    const sep = "\u0000";
    const key = cacheKeyOf("fetch", "https://example.com", "markdown", "50000");
    expect(key).toBe(`fetch${sep}https://example.com${sep}markdown${sep}50000`);
  });

  it("소문자 변환 및 공백 제거", () => {
    const sep = "\u0000";
    const key = cacheKeyOf("  FETCH ", "URL");
    expect(key).toBe(`fetch${sep}url`);
  });

  it("단일 part 처리", () => {
    expect(cacheKeyOf("fetch")).toBe("fetch");
  });

  it("포트 있는 URL 처리 (충돌 없음)", () => {
    const withPort = cacheKeyOf("fetch", "https://example.com:8080/path", "markdown", "1000");
    const withoutPort = cacheKeyOf("fetch", "https://example.com", "8080/path", "1000");
    expect(withPort).not.toBe(withoutPort);
  });
});

describe("타임아웃 초 결정", () => {
  it("유효한 값 반환", () => {
    expect(pickTimeoutSeconds(30, 10)).toBe(30);
  });

  it("값이 없을 때 fallback 사용 (문자열 등 타입 오류는 설정 계약이 거른다 — C7)", () => {
    expect(pickTimeoutSeconds(undefined, 15)).toBe(15);
  });

  it("최솟값 1 적용", () => {
    expect(pickTimeoutSeconds(0, 10)).toBe(1);
    expect(pickTimeoutSeconds(-5, 10)).toBe(1);
  });
});

describe("캐시 TTL 밀리초 결정", () => {
  it("분을 밀리초로 변환", () => {
    expect(pickCacheTtlMs(15, 10)).toBe(900_000);
  });

  it("유효하지 않은 값 → fallback 사용", () => {
    expect(pickCacheTtlMs(undefined, 15)).toBe(900_000);
  });

  it("0 허용 (캐시 비활성화)", () => {
    expect(pickCacheTtlMs(0, 15)).toBe(0);
  });
});

describe("응답 텍스트 읽기", () => {
  const encoder = new TextEncoder();

  it("S3 정상 본문은 전부 읽고 truncated: false, readError 없음", async () => {
    const result = await readBodyText(new Response("hello world"), 1_000);
    expect(result).toEqual({ text: "hello world", truncated: false });
  });

  it("S3 상한과 정확히 같은 길이의 본문은 잘리지 않는다", async () => {
    const result = await readBodyText(new Response("abcde"), 5);
    expect(result).toEqual({ text: "abcde", truncated: false });
  });

  it("S1 본문을 읽다 실패하면 받은 앞부분을 남기고 truncated + readError — 예외 아님", async () => {
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(encoder.encode("abc"));
          return;
        }
        controller.error(new Error("connection reset"));
      },
    });
    const result = await readBodyText(new Response(stream), 1_000);
    expect(result.text).toBe("abc");
    expect(result.truncated).toBe(true);
    expect(result.readError).toContain("connection reset");
  });

  it("S2 상한을 넘으면 잘라내고 truncated: true", async () => {
    const result = await readBodyText(new Response("abcdefghijklmnopqrstuvwxyz"), 5);
    expect(result.text).toBe("abcde");
    expect(result.text.length).toBeLessThanOrEqual(5);
    expect(result.truncated).toBe(true);
    expect(result.readError).toBeUndefined();
  });

  it("S2 여러 조각에 걸쳐 상한을 넘어도 상한까지만", async () => {
    const chunks = ["abc", "def", "ghi"];
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(encoder.encode(next));
      },
    });
    const result = await readBodyText(new Response(stream), 7);
    expect(result).toEqual({ text: "abcdefg", truncated: true });
  });

  it("본문이 없으면 빈 문자열", async () => {
    const result = await readBodyText({ body: null }, 1_000);
    expect(result).toEqual({ text: "", truncated: false });
  });
});

// T-216 이 두 함수를 다시 쓰기 전에 기존 코드로 먼저 고정한 경계값.
describe("설정값 변환 경계 (T-216)", () => {
  it("S1·S2 타임아웃은 내림한 정수 초", () => {
    expect(pickTimeoutSeconds(10, 30)).toBe(10);
    expect(pickTimeoutSeconds(10.9, 30)).toBe(10);
  });

  it("S4 유한하지 않은 값은 fallback", () => {
    expect(pickTimeoutSeconds(Number.NaN, 30)).toBe(30);
    expect(pickTimeoutSeconds(Number.POSITIVE_INFINITY, 30)).toBe(30);
  });

  it("S5 fallback 에도 내림·최소 1초가 걸린다", () => {
    expect(pickTimeoutSeconds(undefined, 0.5)).toBe(1);
  });

  it("S6·S8 TTL — 분을 ms 로, 음수는 0", () => {
    expect(pickCacheTtlMs(15, 99)).toBe(900_000);
    expect(pickCacheTtlMs(-3, 15)).toBe(0);
  });

  it("S9 TTL — 유한하지 않은 값은 fallback 분", () => {
    expect(pickCacheTtlMs(Number.NaN, 15)).toBe(900_000);
    expect(pickCacheTtlMs(Number.POSITIVE_INFINITY, 15)).toBe(900_000);
  });

  it("S10 TTL — ms 로 반올림", () => {
    expect(pickCacheTtlMs(0.5, 15)).toBe(30_000);
    expect(pickCacheTtlMs(1 / 3, 15)).toBe(20_000);
    expect(pickCacheTtlMs(0.0001, 15)).toBe(6);
  });

  it("S11 finiteNumber — 유한한 수만 통과한다", () => {
    expect(finiteNumber(3)).toBe(3);
    expect(finiteNumber(0)).toBe(0);
    expect(finiteNumber(-1.5)).toBe(-1.5);
    expect(finiteNumber(Number.NaN)).toBeUndefined();
    expect(finiteNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(finiteNumber("3")).toBeUndefined();
    expect(finiteNumber(undefined)).toBeUndefined();
  });
});

describe("본문 읽기 경계 (T-244)", () => {
  const encoder = new TextEncoder();
  const streamOf = (...chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(next);
      },
    });

  it("R1 문자 중간에서 갈린 두 조각도 깨지지 않는다", async () => {
    const bytes = encoder.encode("한글");
    const result = await readBodyText(new Response(streamOf(bytes.subarray(0, 4), bytes.subarray(4))), 1_000);
    expect(result).toEqual({ text: "한글", truncated: false });
  });

  it("R2 상한이 첫 조각 끝에 걸리고 뒤에 조각이 더 있으면 첫 조각까지만, truncated", async () => {
    const result = await readBodyText(new Response(streamOf(encoder.encode("abc"), encoder.encode("def"))), 3);
    expect(result).toEqual({ text: "abc", truncated: true });
  });
});

describe("fitToLimit (T-254)", () => {
  const bytes = (n: number): Uint8Array => new Uint8Array(n).fill(1);

  it("C1 남은 칸보다 작은 조각은 그대로", () => {
    const chunk = bytes(4);
    expect(fitToLimit(chunk, 10)).toEqual({ kept: chunk, truncated: false });
  });

  it("C2 남은 칸과 같은 조각은 잘린 것이 아니다", () => {
    expect(fitToLimit(bytes(4), 4)).toEqual({ kept: bytes(4), truncated: false });
  });

  it("C3 남은 칸보다 큰 조각은 앞부분만", () => {
    expect(fitToLimit(bytes(5), 3)).toEqual({ kept: bytes(3), truncated: true });
  });

  it("C4 남은 칸이 0이면 빈 조각", () => {
    expect(fitToLimit(bytes(2), 0)).toEqual({ kept: new Uint8Array(0), truncated: true });
  });

  it("C5 같은 입력엔 같은 결과이고 입력은 그대로", () => {
    const chunk = bytes(5);
    expect(fitToLimit(chunk, 3)).toEqual(fitToLimit(chunk, 3));
    expect(chunk).toEqual(bytes(5));
  });
});

describe("기본값 상수 (T-254)", () => {
  it("C11 타임아웃 30초, 캐시 15분", () => {
    expect(WEB_TIMEOUT_SECONDS_DEFAULT).toBe(30);
    expect(WEB_CACHE_TTL_MINUTES_DEFAULT).toBe(15);
  });
});

describe("취소 실패 (T-254)", () => {
  it("C6 상한을 넘겨 멈춘 뒤 cancel 이 reject 돼도 예외 없이 앞부분과 사유를 남긴다", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode("abcdefgh"));
      },
      cancel() {
        throw new Error("cancel boom");
      },
    });
    const result = await readBodyText({ body }, 5);
    expect(result.text).toBe("abcde");
    expect(result.truncated).toBe(true);
    expect(result.readError).toBe("cancel failed: cancel boom");
  });
});

describe("HTML 판정 isHtmlBody (T-244)", () => {
  it.each([
    ["H1", "text/html; charset=utf-8", "hello", true],
    ["H2", "text/plain", "<!doctype html><html><body>x</body></html>", true],
    ["H3", undefined, "<html><body>x</body></html>", true],
    ["H3", "", "<html><body>x</body></html>", true],
    ["H4", "text/plain", "\n  <!DOCTYPE HTML><p>x</p>", true],
    ["H5", "text/plain", "just text", false],
    ["H6", "application/json", '{"a":"<html>"}', false],
    ["H7", "text/plain", `${"a".repeat(300)}<html>`, false],
    ["H8", "application/xhtml+xml", "<p>x</p>", true],
  ])("%s %j + 본문 → %s", (_id, contentType, body, expected) => {
    expect(isHtmlBody(contentType, body)).toBe(expected);
  });
});
