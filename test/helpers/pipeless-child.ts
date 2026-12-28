import { EventEmitter } from "node:events";
import { expect } from "vitest";

/**
 * 파일 한도(EMFILE)에 걸렸을 때 node 의 `spawn` 이 돌려주는 자식 (Mac·node 24 실측, T-2352): 스트림도 pid 도 없고, 다음 틱에
 * `error`, 이어 `close` 가 온다. `exit` 는 오지 않는다.
 */
export class PipelessChild extends EventEmitter {
  readonly stdio = undefined;
  readonly stdin = undefined;
  readonly stdout = undefined;
  readonly stderr = undefined;
  readonly pid = undefined;
  readonly exitCode = null;
  readonly signalCode = null;
  /** `kill` 이 불린 횟수 — 뜬 적 없는 자식에는 0 이어야 한다. */
  kills = 0;

  constructor(command: string) {
    super();
    process.nextTick(() => {
      this.emit("error", Object.assign(new Error(`spawn ${command} EMFILE`), { code: "EMFILE" }));
      this.emit("close", -24, null);
    });
  }
  kill(): boolean {
    this.kills += 1;
    return false;
  }
}

/** `run` 이 도는 동안과 그 뒤 50ms 에 처리되지 않은 예외·거부가 하나도 없음을 확인하고 `run` 의 결과를 돌려준다. */
export async function withoutUncaught<T>(run: () => Promise<T>): Promise<T> {
  const seen: unknown[] = [];
  const note = (error: unknown): void => {
    seen.push(error);
  };
  process.on("uncaughtException", note);
  process.on("unhandledRejection", note);
  try {
    const result = await run();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toEqual([]);
    return result;
  } finally {
    process.off("uncaughtException", note);
    process.off("unhandledRejection", note);
  }
}

/** `promise` 가 거부한 오류. 이행되거나 3초 안에 끝나지 않으면 테스트가 실패한다. */
export async function rejectionOf(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("HANG")), 3_000);
  });
  try {
    const outcome = await Promise.race([
      promise.then(
        () => undefined,
        (error: unknown) => error,
      ),
      hang,
    ]);
    if (!(outcome instanceof Error)) throw new Error("거부되지 않았다");
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}
