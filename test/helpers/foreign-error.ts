import vm from "node:vm";

/**
 * 새 vm 컨텍스트에서 만든 오류 — 테스트 파일의 `Error`와 다른 realm이라 `instanceof Error`가 거짓이다.
 * e2e(`vmForks`)에서 Node 내장 `fs`가 던지는 오류의 모양을 unit에서 만들 때 쓴다.
 */
export function foreignError(code: string, errno: number): Error {
  return vm.runInNewContext(
    `const e = new Error("${code}: simulated, scandir"); e.code = "${code}"; e.errno = ${String(errno)}; e.syscall = "scandir"; e`,
  ) as Error;
}
