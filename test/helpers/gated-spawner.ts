/**
 * 끝 확인(`endAllAndConfirm`)을 테스트가 손으로 푸는 spawner (T-2287). 셸은 진짜로 뜨지만, 끝내기를 부르면 신호를 보내지
 * 않고 `release` 를 기다린다 — 확인을 기다리는 동안 무슨 일이 생기는지 볼 수 있다. `release` 가 셸을 실제로 끝낸다.
 */
import { spawnSandboxed, type SandboxStarted } from "../../src/platform/sandbox/spawn-sandboxed.js";
import { passThroughSpawner } from "./fake-kernel.js";

export type GatedEnd = {
  /** `endAllAndConfirm` 이 불릴 때 받은 한도. */
  readonly limitMs: number;
  /** 셸을 끝내고, 부른 쪽에 `confirmed` 를 돌려준다. */
  release(confirmed: boolean): void;
};
type Options = Parameters<typeof spawnSandboxed>[2];

export function gatedSpawner() {
  const inner = passThroughSpawner();
  const ends: GatedEnd[] = [];
  const options: Options[] = [];
  const started: Promise<SandboxStarted>[] = [];
  const spawner: typeof spawnSandboxed = (kernel, argv, opts) => {
    options.push(opts);
    const result = inner(kernel, argv, opts);
    if (!result.ok) return result;
    started.push(result.process.started);
    return {
      ok: true,
      process: {
        ...result.process,
        endAllAndConfirm: (limitMs) =>
          new Promise((resolve) => {
            let released = false;
            ends.push({
              limitMs,
              release: (confirmed) => {
                if (released) return;
                released = true;
                void result.process.endAllAndConfirm(limitMs).then(() => resolve(confirmed));
              },
            });
          }),
      },
    };
  };
  return {
    spawner,
    /** 불린 순서대로. */
    ends,
    options,
    /** `index` 번째로 띄운 셸의 프로세스. */
    child: async (index = 0) => {
      const result = await started[index];
      if (!result?.ok) throw new Error("셸이 뜨지 않았다");
      return result.child;
    },
    /** 아직 풀지 않은 것을 모두 푼다 — `afterEach` 용. */
    releaseAll: () => {
      for (const end of ends) end.release(true);
    },
  };
}
