/** `spawnFn` 에 넣는 가짜 자식 — 프로세스 없이 bubblewrap 시작의 순서를 본다. */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/** 파이프 자리만 스트림이고, `ignore`·fd 번호 자리는 진짜 자식처럼 null 이다. */
export class FakeChild extends EventEmitter {
  readonly stdio: Array<PassThrough | null>;
  readonly pid = 999_999;
  exitCode: number | null = null;
  signalCode: string | null = null;

  constructor(readonly command: string, stdio: readonly unknown[]) {
    super();
    this.stdio = stdio.map((slot) => (slot === "pipe" ? new PassThrough() : null));
  }
  get stdin() {
    return this.stdio[0];
  }
  get stdout() {
    return this.stdio[1];
  }
  get stderr() {
    return this.stdio[2];
  }
  end(code: number | null, signal: string | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
    for (const stream of this.stdio) stream?.end();
    this.emit("close", code, signal);
  }
  kill(signal = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.signalCode = signal;
    setImmediate(() => this.end(null, signal));
    return true;
  }
}
