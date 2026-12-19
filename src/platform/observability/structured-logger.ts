/**
 * Structured logging — the `StructuredLogger` port and its two implementations.
 *
 * - `SinkStructuredLogger` is the production logger. It hands each record to a `LogSink` (the gateway.log /
 *   cli.log `FileLogSink`) and keeps nothing in memory: a long-running Gateway or chat window must not grow
 *   with every line it logs, and the sink already holds the record (T-495).
 * - `InMemoryStructuredLogger` keeps every record in memory and exposes `snapshot()`. It takes no sink and is
 *   meant for tests that assert on what was logged; nothing in production reads it.
 *
 * `snapshot()` is deliberately not part of `StructuredLogger`: consumers depend on the port only, and a test
 * that wants to read the records of an assembled (sink-backed) logger injects a recording sink instead.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogEntry = {
  at: string;
  level: LogLevel;
  event: string;
  [key: string]: unknown;
};

export type LogBindings = Record<string, unknown>;

/** Port through which the logger emits records. Implemented by `FileLogSink` in `file-log-sink.ts`. */
export interface LogSink {
  write(entry: LogEntry): void;
}

export interface StructuredLogger {
  child(bindings: LogBindings): StructuredLogger;
  debug(event: string, fields?: LogBindings): void;
  info(event: string, fields?: LogBindings): void;
  warn(event: string, fields?: LogBindings): void;
  error(event: string, fields?: LogBindings): void;
  log(level: LogLevel, event: string, fields?: LogBindings): void;
}

function nowIso(): string {
  return new Date().toISOString();
}

function cloneValue<T>(value: T): T {
  if (value === undefined) {
    return undefined as T;
  }
  return structuredClone(value);
}

/** Builds one record: timestamp, level, event, then the logger's bindings, then a copy of the call's fields. */
function buildEntry(now: () => string, bindings: LogBindings, level: LogLevel, event: string, fields: LogBindings): LogEntry {
  return {
    at: now(),
    level,
    event,
    ...bindings,
    ...cloneValue(fields),
  };
}

function mergeBindings(parent: LogBindings, extra: LogBindings): LogBindings {
  return { ...parent, ...cloneValue(extra) };
}

/** Production logger: every record goes to the sink and none is retained. Children share the root's sink. */
export class SinkStructuredLogger implements StructuredLogger {
  private readonly sink: LogSink;
  private readonly now: () => string;
  private readonly bindings: LogBindings;

  constructor(options: { sink: LogSink; now?: () => string; bindings?: LogBindings }) {
    this.sink = options.sink;
    this.now = options.now ?? nowIso;
    this.bindings = cloneValue(options.bindings ?? {});
  }

  child(bindings: LogBindings = {}): SinkStructuredLogger {
    return new SinkStructuredLogger({ sink: this.sink, now: this.now, bindings: mergeBindings(this.bindings, bindings) });
  }

  debug(event: string, fields: LogBindings = {}): void {
    this.log("debug", event, fields);
  }

  info(event: string, fields: LogBindings = {}): void {
    this.log("info", event, fields);
  }

  warn(event: string, fields: LogBindings = {}): void {
    this.log("warn", event, fields);
  }

  error(event: string, fields: LogBindings = {}): void {
    this.log("error", event, fields);
  }

  log(level: LogLevel, event: string, fields: LogBindings = {}): void {
    this.sink.write(buildEntry(this.now, this.bindings, level, event, fields));
  }
}

class InMemoryLoggerState {
  readonly now: () => string;
  readonly entries: LogEntry[] = [];

  constructor(now: () => string) {
    this.now = now;
  }
}

/** Test logger: keeps every record (children share the root's list) and hands out copies via `snapshot()`. */
export class InMemoryStructuredLogger implements StructuredLogger {
  private readonly state: InMemoryLoggerState;
  private readonly bindings: LogBindings;

  /** `shared` is set only by `child()`; the state class is module-private, so callers build roots only. */
  constructor(options: { now?: () => string } = {}, shared?: { state: InMemoryLoggerState; bindings: LogBindings }) {
    this.state = shared?.state ?? new InMemoryLoggerState(options.now ?? nowIso);
    this.bindings = shared?.bindings ?? {};
  }

  child(bindings: LogBindings = {}): InMemoryStructuredLogger {
    return new InMemoryStructuredLogger({}, { state: this.state, bindings: mergeBindings(this.bindings, bindings) });
  }

  debug(event: string, fields: LogBindings = {}): void {
    this.log("debug", event, fields);
  }

  info(event: string, fields: LogBindings = {}): void {
    this.log("info", event, fields);
  }

  warn(event: string, fields: LogBindings = {}): void {
    this.log("warn", event, fields);
  }

  error(event: string, fields: LogBindings = {}): void {
    this.log("error", event, fields);
  }

  log(level: LogLevel, event: string, fields: LogBindings = {}): void {
    this.state.entries.push(buildEntry(this.state.now, this.bindings, level, event, fields));
  }

  snapshot(): LogEntry[] {
    return this.state.entries.map((entry) => cloneValue(entry));
  }
}
