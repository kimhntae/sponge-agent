#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// tsx/esm(ESM 전용 로더)는 CJS 의존성 내부 require('./x.json')을 ESM 코드로 변환해 넘겨 크래시한다 — CJS+ESM 통합 로더를 쓴다.
const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
const args = process.argv.slice(2);
// `gateway run` is what the installed service definition calls (src/core/daemon/service-definition.ts), not a command for
// users: the Gateway in the foreground, under this wrapper. It is answered here and not in the CLI because the Gateway
// has to be its own process started from its own entry file: that path in the command line is how `sponge gateway stop`
// recognizes it (src/platform/gateway/control.ts). The service manager acts on how this process ends, so the signal
// forwarding and the mirrored exit below are part of that contract.
const isServiceRun = args.length === 2 && args[0] === 'gateway' && args[1] === 'run';
const childArgs = isServiceRun
  ? [path.join(__dirname, '../src/entrypoints/gateway/index.ts')]
  : [path.join(__dirname, '../src/entrypoints/sponge/index.ts'), ...args];

// The loader must not take settings or code from a folder the agent can write: it reads sponge's own tsconfig, not one
// found from the working folder, and no transform cache from the shared temporary folder. Why, and the same arguments and
// values for the processes started later: src/platform/process/ts-launch.ts, which this file cannot import.
// test/tooling/page-extractor-launch.test.ts keeps the two equal.
const env = {
  ...process.env,
  TSX_TSCONFIG_PATH: path.join(__dirname, '../tsconfig.json'),
  TSX_DISABLE_CACHE: '1',
};

const child = spawn(
  process.execPath,
  ['--import', tsxLoader, ...childArgs],
  { stdio: 'inherit', env },
);
// Forward termination signals to the child so it can run its own cleanup; the wrapper then mirrors how the child ended.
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
