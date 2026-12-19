/**
 * vitest 설정(unit·tooling·e2e)의 워커 수를 정한다. 워커 세션 여러 개가 한 기계에서 동시에 테스트를 돌리면 부하가 폭주해
 * 통과할 테스트가 시간 초과로 실패하므로, 로컬 값을 `SPONGE_VITEST_WORKERS` 로 낮추거나 올릴 수 있게 한다.
 *
 * 환경 변수는 설정 파일이 읽어 넘긴다. 값이 있으면 CI·로컬 기본보다 앞선다. 빈 문자열은 없는 것으로 보고, 1 이상의 정수가 아니면
 * 설정 로드를 멈춘다 — 오타가 조용히 기본값이 되면 낮춘 줄 알고 그대로 돈다.
 * Vitest 자체 변수 `VITEST_MAX_WORKERS` 는 설정이 해석된 뒤에 덮으므로 이 값보다 앞선다.
 */
export function vitestWorkers(override: string | undefined, fallback: number): number {
  if (override === undefined || override === "") return fallback;
  if (!/^[1-9]\d*$/.test(override)) {
    throw new Error(`SPONGE_VITEST_WORKERS 는 1 이상의 정수여야 한다 — 받은 값: "${override}"`);
  }
  return Number(override);
}

/**
 * unit·tooling 설정이 같이 쓰는 기본값 — CI 면 2, 로컬은 코어의 절반·최대 6. 여러 세션이 같이 돌아도 기계가 포화되지 않게 한다.
 * `ci` 는 환경 변수 `CI` 의 값이고, 비어 있으면 로컬이다. 덮어쓰기는 `vitestWorkers` 가 한다.
 */
export function cappedDefaultWorkers(cpus: number, ci: string | undefined): number {
  return ci ? 2 : Math.max(1, Math.min(Math.floor(cpus / 2), 6));
}
