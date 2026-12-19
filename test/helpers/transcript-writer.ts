/**
 * `TranscriptWriter.append()`/`appendDebugPrompt()`는 fire-and-forget이라 파일시스템 단언 전에
 * 내부 쓰기 체인이 끝나기를 기다려야 한다.
 *
 * 고정 시간(`setTimeout(20|30)`)을 자면 전체 스위트를 병렬로 돌릴 때 그 안에 끝나지 않아 간헐적으로
 * 실패한다(2026-08-20 writer 테스트 두 번, 2026-10-03 AC-10). 시계를 추측하는 대신 writer가 세션별로
 * 들고 있는 프로미스 체인을 직접 기다린다 — 결정적이고 더 빠르다.
 */
export async function flushTranscriptWriter(writer: object): Promise<void> {
  // 테스트가 private `chains`를 들여다보는 유일한 지점 — 외부 경계가 아니라 테스트 한정 접근이다.
  const chains = (writer as { chains?: Map<string, Promise<void>> }).chains;
  if (chains) {
    await Promise.all([...chains.values()]);
    return;
  }
  // NoopTranscriptWriter 등 체인이 없는 구현은 기다릴 것이 없다.
  await Promise.resolve();
}
