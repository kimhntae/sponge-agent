/**
 * 파일 시스템 호출 하나를 "권한 거부"로 실패시킨다 (T-1886).
 *
 * chmod 로 막은 파일·폴더는 root 에게 막히지 않는다 — DAC 를 무시하기 때문이다. 그래서 "쓰기·읽기·지우기가 실패하면"을
 * 보는 테스트는 실행 기계의 권한에 기대지 않게, 실패를 직접 넣는다. 판정은 기계와 무관하게 같고, `skipIf(root)` 로
 * 건너뛰어 root 에서 그 보호를 아무도 안 보게 되는 일도 없다.
 *
 * - `target` 은 `node:fs` 또는 `node:fs/promises` 의 **기본 객체**, `method` 는 그 함수 이름이다. `matches(path)` 가 참인
 *   호출만 실패하고 나머지는 원래 함수로 넘어간다(첫 인자를 경로로 읽는다).
 * - 동기 함수는 던지고 `fs/promises` 의 함수는 거부한다. 오류는 Node 가 내는 모양 그대로 — `code: "EACCES"`·`errno: -13`·
 *   `syscall`·`path`·메시지 `EACCES: permission denied, <syscall> '<path>'`.
 * - 이름으로 가져온 함수(`import { readFileSync } from "node:fs"`)는 기본 객체를 바꾸는 것만으로는 바뀌지 않는다 —
 *   `syncBuiltinESMExports()` 를 바꾼 뒤와 되돌린 뒤 모두 부른다. 빠뜨리면 주입이 조용히 안 닿는다.
 * - unit 테스트 파일은 워커 안에서 모듈을 공유한다 — 호출자가 `finally` 에서 `restore()` 를 반드시 부른다.
 *   `restore()` 는 두 번 불러도 된다.
 * - `restore()` 는 술어가 맞은 호출이 하나도 없었으면 던진다 — 주입이 엉뚱한 자리에 걸려 실패가 나지 않았는데
 *   기대가 우연히 통과하는 일을 막는다. 처음 부를 때만 본다.
 */
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";

/** `method` 이름과 Node 오류의 `syscall` 이 다른 것들 — 그 밖은 이름에서 `Sync` 를 뗀 것이 syscall 이다. */
const SYSCALL_OF: Readonly<Record<string, string>> = {
  readFile: "open",
  writeFile: "open",
  appendFile: "open",
  rm: "rm",
};

function syscallOf(method: string): string {
  const base = method.endsWith("Sync") ? method.slice(0, -"Sync".length) : method;
  return SYSCALL_OF[base] ?? base;
}

/** Node 가 권한 거부로 내는 것과 같은 모양의 오류. */
export function permissionDenied(syscall: string, target: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EACCES: permission denied, ${syscall} '${target}'`), {
    code: "EACCES",
    errno: -13,
    syscall,
    path: target,
  });
}

export interface FsFailure {
  /** 술어가 맞아 실패시킨 호출 수. */
  readonly hits: () => number;
  /** 원래 함수로 되돌린다(이름 import 포함). 처음 부를 때 맞은 호출이 없으면 던진다. */
  restore(): void;
}

export function failFsCalls<T extends object>(
  target: T,
  method: keyof T & string,
  matches: (path: string) => boolean,
): FsFailure {
  const original = target[method] as unknown as (...args: unknown[]) => unknown;
  if (typeof original !== "function") throw new Error(`failFsCalls: ${method} is not a function`);
  const syscall = syscallOf(method);
  const asPromise = isPromiseApi(target);
  if (!asPromise && !method.endsWith("Sync")) {
    throw new Error(`failFsCalls: ${method} is a callback API — use the Sync or node:fs/promises function`);
  }
  let hits = 0;
  const spy = vi.spyOn(target, method as never).mockImplementation(((...args: unknown[]) => {
    const first = args[0];
    const path = typeof first === "string" ? first : first instanceof URL ? first.pathname : String(first);
    if (!matches(path)) return original.apply(target, args);
    hits += 1;
    const error = permissionDenied(syscall, path);
    if (asPromise) return Promise.reject(error);
    throw error;
  }) as never);
  syncBuiltinESMExports();
  let restored = false;
  return {
    hits: () => hits,
    restore() {
      if (restored) return;
      restored = true;
      spy.mockRestore();
      syncBuiltinESMExports();
      if (hits === 0) throw new Error(`failFsCalls: no ${method} call matched — the injected failure never happened`);
    },
  };
}

/** `node:fs/promises` 의 기본 객체인가 — 그 함수들은 던지지 않고 거부한다. */
function isPromiseApi(target: object): boolean {
  return "constants" in target && !("readFileSync" in target);
}
