import { afterAll, afterEach, vi } from "vitest";

// Mark process as running inside tests
process.env["SPONGE_TEST"] = "true";

// Avoid MaxListenersExceededWarning in tests that open many async resources
process.setMaxListeners(128);

// Filter noisy warnings emitted by Node internals during tests
const _origEmit = process.emit.bind(process);
// @ts-expect-error -- overriding process.emit for warning suppression
process.emit = (event: string, ...args: unknown[]) => {
  if (event === "warning") {
    const w = args[0] as Error | undefined;
    if (w && "name" in w && w.name === "MaxListenersExceededWarning") {
      return false;
    }
  }
  return (_origEmit as unknown as (e: string, ...a: unknown[]) => boolean)(event, ...args);
};

afterEach(() => {
  // vitest handles env/global stubs via unstubEnvs / unstubGlobals.
  // Additional cleanup can be placed here as the project grows.
});

// unit 테스트는 워커 안에서 모듈·프로세스를 공유한다(vitest.unit.config.ts의 `isolate: false`).
// 파일 하나가 남긴 가짜 타이머·환경변수가 같은 워커의 다음 파일로 새지 않게 파일 끝에서 되돌린다.
const envAtFileStart = { ...process.env };
afterAll(() => {
  vi.useRealTimers();
  for (const key of Object.keys(process.env)) {
    if (!(key in envAtFileStart)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(envAtFileStart)) {
    if (process.env[key] !== value) process.env[key] = value;
  }
});
