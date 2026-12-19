#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// tsx/esm(ESM 전용 로더)는 CJS 의존성 내부 require('./x.json')을 ESM 코드로 변환해 넘겨 크래시한다 — CJS+ESM 통합 로더를 쓴다.
const tsxLoader = require.resolve('tsx');
const entry = path.join(__dirname, '../src/entrypoints/sponge/index.ts');

const child = spawn(
  process.execPath,
  ['--import', tsxLoader, entry, ...process.argv.slice(2)],
  { stdio: 'inherit', env: process.env },
);
// Forward termination signals to the CLI so it can run its own cleanup; the wrapper then mirrors how the child ended.
const forwarded = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const forwarders = new Map();
for (const sig of forwarded) {
  const forward = () => { child.kill(sig); };
  forwarders.set(sig, forward);
  process.on(sig, forward);
}
child.on('exit', (code, signal) => {
  for (const [sig, forward] of forwarders) process.removeListener(sig, forward);
  if (signal) {
    // Re-raise the same signal so the caller sees a signal death; fall back to the shell convention if it is ignored.
    process.kill(process.pid, signal);
    setTimeout(() => process.exit(128 + (os.constants.signals[signal] ?? 0)), 100);
    return;
  }
  process.exit(code ?? 0);
});
