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
 *
 * Every string value of a record has credential shapes masked (`core/security/credential-patterns.ts`), nested values
 * and bindings included (T-2262). A provider's error text can quote a key, and masking at each call site would miss
 * the next one. Both loggers do it, so a test sees the record production writes. Not covered: field and event names
 * (fixed in code), a secret whose shape is not in the pattern list, and a key a caller already cut shorter than its
 * pattern.
 *
 * An `Error` value is recorded as `{ name, message, stack, cause }` (T-2264). Its own fields are not enumerable, so
 * neither the masking nor `JSON.stringify` would see them: the line would say `{}` and the reason would be lost. Other
 * properties (`code`, `errors`) are not recorded, and an `Error` inside a `Map` or `Set` is not reached.
 *
 * A record below the sink's level is dropped before any of this work (`LogSink.accepts`).
 */
import { inspect } from "node:util";
import { maskCredentials, scanForCredentials } from "../../core/security/credential-patterns.js";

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
  /**
   * Whether `write` would keep a record of this level. The logger asks first, so a dropped record costs no copy and no
   * masking. A sink without it is handed every record.
   */
  accepts?(level: LogLevel): boolean;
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

/**
 * The text with credential shapes masked. The patterns are tested first because `maskCredentials` compiles them anew on
 * every call, which cost several times the rest of a log line.
 */
function maskText(text: string): string {
  return scanForCredentials(text) !== undefined ? maskCredentials(text).masked : text;
}

/** Masks every string inside `container`, in place. `seen` ends a walk over values that refer to each other. */
function maskStringsIn(container: object, seen: Set<object>): void {
  seen.add(container);
  // Bytes hold no strings, and walking them would visit every element.
  if (ArrayBuffer.isView(container)) return;
  for (const [key, value] of Object.entries(container)) {
    if (typeof value === "string") {
      const masked = maskText(value);
      if (masked !== value) Reflect.set(container, key, masked);
    } else if (typeof value === "object" && value !== null && !seen.has(value)) {
      maskStringsIn(value, seen);
    }
  }
}

/** A string as is, nothing for `undefined`, anything else as `inspect` text. Runs no display function of the value. */
function asText(value: unknown): string | undefined {
  if (value === undefined || typeof value === "string") return value;
  return inspect(value, { customInspect: false });
}

/**
 * One field of an error. Reading can throw: the runtime builds `stack` on first read, from a name and message that may
 * not convert to text. The log call must survive that, so the field says it could not be read.
 */
function readField(read: () => unknown): unknown {
  try {
    return read();
  } catch (error: unknown) {
    void error;
    return "[Unreadable]";
  }
}

/**
 * An error as a plain object of texts. A cause that is not an `Error` becomes text too: it can hold functions, BigInts
 * or a reference to itself, and copying or serializing those would throw out of the log call. `ancestors` are the errors
 * whose cause chain led here; meeting one again ends the chain for the same reason.
 */
function describeError(error: Error, ancestors: readonly Error[]): LogBindings {
  const cause = readField(() => error.cause);
  const chain = [...ancestors, error];
  const texts = {
    name: asText(readField(() => error.name)),
    message: asText(readField(() => error.message)),
    stack: asText(readField(() => error.stack)),
    cause: cause instanceof Error ? (chain.includes(cause) ? "[Circular]" : describeError(cause, chain)) : asText(cause),
  };
  return Object.fromEntries(Object.entries(texts).filter(([, text]) => text !== undefined));
}

/** Plain containers and class instances, which `structuredClone` also copies by their own enumerable properties. */
function holdsProperties(value: object): boolean {
  return Array.isArray(value) || Object.prototype.toString.call(value) === "[object Object]";
}

/** The value with every error in it described. Containers are copied, never changed; `seen` maps each to its copy. */
function describeErrorsIn(value: unknown, seen: Map<object, object>): unknown {
  if (value instanceof Error) return describeError(value, []);
  if (typeof value !== "object" || value === null || !holdsProperties(value)) return value;
  return seen.get(value) ?? copyDescribed(value, Array.isArray(value) ? new Array<unknown>(value.length) : {}, seen);
}

/** Fills `copy` with the properties of `container`, errors described. */
function copyDescribed<T extends object>(container: object, copy: T, seen: Map<object, object>): T {
  seen.set(container, copy);
  for (const [key, item] of Object.entries(container)) {
    // Defined, not assigned: assigning a `__proto__` key would lose it.
    Object.defineProperty(copy, key, { value: describeErrorsIn(item, seen), writable: true, enumerable: true, configurable: true });
  }
  return copy;
}

/**
 * The logger's own copy of what a caller passed, errors described and strings masked. The caller's object keeps its
 * values. Errors come first: `structuredClone` renames an error subclass to `Error` and rejects some causes.
 */
function copyMasked(values: LogBindings): LogBindings {
  const described: LogBindings = {};
  const copy = cloneValue(copyDescribed(values, described, new Map()));
  maskStringsIn(copy, new Set());
  return copy;
}

/** Builds one record: timestamp, level, event, then the logger's bindings, then a masked copy of the call's fields. */
function buildEntry(now: () => string, bindings: LogBindings, level: LogLevel, event: string, fields: LogBindings): LogEntry {
  return {
    at: now(),
    level,
    event,
    ...bindings,
    ...copyMasked(fields),
  };
}

function mergeBindings(parent: LogBindings, extra: LogBindings): LogBindings {
  return { ...parent, ...copyMasked(extra) };
}

/** Production logger: every record goes to the sink and none is retained. Children share the root's sink. */
export class SinkStructuredLogger implements StructuredLogger {
  private readonly sink: LogSink;
  private readonly now: () => string;
  private readonly bindings: LogBindings;

  constructor(options: { sink: LogSink; now?: () => string; bindings?: LogBindings }) {
    this.sink = options.sink;
    this.now = options.now ?? nowIso;
    this.bindings = copyMasked(options.bindings ?? {});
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
    if (this.sink.accepts?.(level) === false) return;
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
