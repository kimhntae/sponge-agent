import type { LogEntry, LogLevel, LogSink } from "./structured-logger.js";

export interface StderrLogSinkOptions {
  /** Where one finished line goes. The entrypoint passes its stderr writer; the sink touches no stream itself. */
  write: (line: string) => void;
  minLevel?: LogLevel;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * Sink for short-lived commands that have no log file (e.g. `sponge project new`): each record becomes one
 * JSON line handed to the injected writer. Default threshold is `warn` so a normal run prints nothing.
 * A failing writer is swallowed — a lost warning must not fail the command (same fail-soft rule as FileLogSink).
 */
export class StderrLogSink implements LogSink {
  private readonly writeLine: (line: string) => void;
  private readonly minLevel: number;

  constructor(options: StderrLogSinkOptions) {
    this.writeLine = options.write;
    this.minLevel = LEVEL_ORDER[options.minLevel ?? "warn"];
  }

  accepts(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= this.minLevel;
  }

  write(entry: LogEntry): void {
    if (!this.accepts(entry.level)) return;
    try {
      this.writeLine(`${JSON.stringify(entry)}\n`);
    } catch (error: unknown) {
      void error;
    }
  }
}
