import { assembleFoundation } from "../../src/entrypoints/gateway/assembly/foundation.js";
import type { LogEntry, LogSink } from "../../src/platform/observability/structured-logger.js";

/**
 * 조립된 로거(운영용 `SinkStructuredLogger`)가 남긴 기록을 테스트가 읽는 통로.
 * 운영 로거는 기록을 메모리에 두지 않으므로(T-495), 조립 호스트의 `logSink` 칸에 이 sink 를 넘기고 여기서 읽는다.
 * 레벨 필터가 없어 debug 기록도 남는다.
 */
export class RecordingLogSink implements LogSink {
  private readonly recorded: LogEntry[] = [];

  write(entry: LogEntry): void {
    this.recorded.push(entry);
  }

  /** 지금까지 받은 기록의 사본 — 메모리 로거의 `snapshot()` 과 같은 쓰임. */
  entries(): LogEntry[] {
    return this.recorded.map((entry) => structuredClone(entry));
  }
}

/**
 * `assembleFoundation` 을 기록 sink 와 함께 부르고, 조립 결과에 `logs()`(그 sink 가 받은 기록의 사본)를 붙여 돌려준다.
 * 조립 로거는 기록을 보관하지 않으므로 조립 테스트는 이 함수로 기록을 읽는다.
 */
export async function assembleFoundationRecorded(
  host: Omit<Parameters<typeof assembleFoundation>[0], "logSink">,
): Promise<Awaited<ReturnType<typeof assembleFoundation>> & { logs: () => LogEntry[] }> {
  const sink = new RecordingLogSink();
  const foundation = await assembleFoundation({ ...host, logSink: sink });
  return { ...foundation, logs: () => sink.entries() };
}
