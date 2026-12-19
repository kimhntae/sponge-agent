/**
 * 문구 객체(`ko`·`en` 두 벌)를 끝까지 내려가 `경로 → 문자열`로 편다. 함수 문구는 대표 인자로 불러 결과를 본다.
 * 인자는 문구에 그대로 끼워지므로 한글이 없는 값을 넣는다 — 숫자·불리언 자리에 문자열이 들어가도 문장은 만들어진다.
 */
export function copyLeaves(node: unknown, path = ""): Array<[string, string]> {
  if (typeof node === "string") return [[path, node]];
  if (typeof node === "function") {
    const args = Array.from({ length: node.length }, (_, i) => `arg${i}`);
    return [[`${path}()`, String((node as (...a: unknown[]) => unknown)(...args))]];
  }
  if (node && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) => copyLeaves(value, path ? `${path}.${key}` : key));
  }
  throw new Error(`문구가 아닌 값: ${path}`);
}

export const HANGUL = /[가-힣]/;
