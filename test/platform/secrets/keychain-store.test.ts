// T-2430 C1~C6·C8·D1~D4·PM-35 — 키체인 구현. 실제 `security` 는 띄우지 않는다: 저장소는 대역, 실행기는 가짜 spawn 으로 본다.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ calls: [] as unknown[][], child: undefined as unknown }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: (...args: unknown[]) => {
    spawned.calls.push(args);
    return spawned.child;
  },
}));

import { dataLayout } from "../../../src/core/config/data-layout.js";
import { openSetup, type SetupStart } from "../../../src/platform/config/save-setup.js";
import { KEYCHAIN_ATTENDED_TIMEOUT_MS, KeychainSecretStore, securityCommand } from "../../../src/platform/secrets/keychain-store.js";
import { openStoredSecrets } from "../../../src/platform/secrets/open-stored-secrets.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { FakeSecurity, leaks } from "../../helpers/fake-security.js";

const REF = { name: "provider.anthropic", alias: "default" };
const VALUE = "FAKE-SECRET-keychain-1";
const storeAt = (security: FakeSecurity, dataDir = "/data/a") => new KeychainSecretStore({ dataDir, run: security.run });

describe("KeychainSecretStore (T-2430)", () => {
  it("C1·C2 값은 표준 입력의 한 줄에만 있고, 항목 이름에 데이터 폴더와 별명이 있다", async () => {
    const security = new FakeSecurity();
    const store = storeAt(security);
    expect(await store.write(REF, VALUE)).toEqual({ ok: true });
    expect(await store.read(REF)).toEqual({ kind: "found", value: VALUE });
    expect(await store.remove(REF)).toEqual({ ok: true });
    expect(await store.read(REF)).toEqual({ kind: "missing" });
    for (const call of security.calls) expect(leaks(call.args.join(" "), VALUE)).toBe(false);
    const line = security.calls[0]!.stdin!;
    expect(leaks(line, VALUE)).toBe(true);
    expect(line.split("\n")).toHaveLength(2);
    expect(line).toContain('-s "sponge-agent:/data/a" -a "provider.anthropic/default"');
    expect(security.calls.slice(1).every((call) => call.stdin === undefined)).toBe(true);
  });

  it("C3 저장할 수 없는 값이면 명령을 부르지 않는다", async () => {
    const security = new FakeSecurity();
    for (const bad of ["a".repeat(1025), "a b", "a\nb", "키", "a\u0000", "a\u007f", ""]) {
      expect((await storeAt(security).write(REF, bad)).ok).toBe(false);
    }
    expect(security.calls).toHaveLength(0);
    expect((await storeAt(security).write(REF, "a".repeat(1024))).ok).toBe(true);
    expect(Buffer.byteLength(security.calls[0]!.stdin!)).toBeLessThanOrEqual(4000);
  });

  it("C4 경로에 제어 문자가 있거나 줄이 4000바이트를 넘으면 부르지 않는다", async () => {
    const security = new FakeSecurity();
    for (const dir of ["/data/a\nb", "/data/\u0007", `/${"d".repeat(4000)}`]) {
      expect((await storeAt(security, dir).write(REF, VALUE)).ok, dir.slice(0, 12)).toBe(false);
    }
    expect(security.calls).toHaveLength(0);
  });

  it("C5 공백·한글·따옴표·역슬래시가 든 경로도 한 줄로 이스케이프되고 되읽힌다", async () => {
    const security = new FakeSecurity();
    const store = storeAt(security, '/내 폴더/a"b\\c');
    await store.write(REF, VALUE);
    expect(security.calls[0]!.stdin).toContain('"sponge-agent:/내 폴더/a\\"b\\\\c"');
    expect(await store.read(REF)).toEqual({ kind: "found", value: VALUE });
  });

  it("C6 실패 이유에 명령이 찍은 글을 싣지 않는다", async () => {
    const security = new FakeSecurity();
    security.next = { kind: "exited", code: 1, stdout: `bad: ${VALUE}` };
    const wrote = await storeAt(security).write(REF, VALUE);
    security.next = { kind: "exited", code: 1, stdout: `bad: ${VALUE}` };
    const read = await storeAt(security).read(REF);
    expect(wrote.ok).toBe(false);
    expect(leaks(JSON.stringify([wrote, read]), VALUE)).toBe(false);
  });

  it("C8 데이터 폴더가 다르면 서로의 값을 못 읽는다", async () => {
    const security = new FakeSecurity();
    await storeAt(security, "/data/a").write(REF, VALUE);
    expect(await storeAt(security, "/data/b").read(REF)).toEqual({ kind: "missing" });
  });

  it.each([
    [{ kind: "exited", code: 44, stdout: "" }, "missing"],
    [{ kind: "exited", code: 1, stdout: "" }, "unreadable"],
    [{ kind: "exited", code: 36, stdout: "" }, "unreadable"],
    [{ kind: "exited", code: 51, stdout: "" }, "unreadable"],
    [{ kind: "exited", code: 128, stdout: "" }, "unreadable"],
    [{ kind: "failed", reason: "ended by SIGKILL" }, "unreadable"],
    [{ kind: "exited", code: 0, stdout: "" }, "unreadable"],
    [{ kind: "exited", code: 0, stdout: "a b\n" }, "unreadable"],
  ] as const)("D1·D2·D4 %j → %s", async (answer, kind) => {
    const security = new FakeSecurity();
    security.next = answer;
    const read = await storeAt(security).read(REF);
    expect(read.kind).toBe(kind);
    if (read.kind === "unreadable") expect(read.reason).not.toBe("");
  });
});

describe("securityCommand — 실행기 (T-2430)", () => {
  class Child extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly kill = vi.fn();
  }
  let child: Child;
  beforeEach(() => {
    child = new Child();
    spawned.child = child;
    spawned.calls.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => vi.useRealTimers());

  it("PM-35 security 는 절대 경로로, 에이전트가 쓸 수 없는 작업 폴더에서 뜬다", async () => {
    vi.stubEnv("PATH", "/tmp/fake-bin");
    vi.stubEnv("ANTHROPIC_API_KEY", VALUE);
    try {
      const running = securityCommand(5000)(["-i"], "line\n");
      child.emit("close", 0, null);
      await running;
      const [file, args, options] = spawned.calls[0] as [string, string[], { cwd: string; env: Record<string, string> }];
      expect([file, args, options.cwd]).toEqual(["/usr/bin/security", ["-i"], "/"]);
      expect(JSON.stringify(options.env)).not.toContain("fake-bin");
      expect(leaks(JSON.stringify(options.env), VALUE)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("E6 여러 값을 읽는 setup 도 답이 없으면 60초 뒤 못 읽음으로 열린다 (T-2433)", async () => {
    const dir = makeTempDir("setup-no-answer-");
    try {
      const layout = dataLayout(dir);
      const writer = openStoredSecrets({ layout, runSecurity: new FakeSecurity().run });
      const names = ["provider.anthropic", "provider.openai", "telegram.bot-token"];
      for (const name of names) await writer.save({ name, alias: "default" }, VALUE, "keychain");
      const stored = openStoredSecrets({ layout, runSecurity: securityCommand(KEYCHAIN_ATTENDED_TIMEOUT_MS) });
      let opened: SetupStart | undefined;
      const opening = openSetup({ configPath: layout.configFile, stored, platform: "darwin" }).then((start) => (opened = start));
      // 설정 파일 읽기는 실제 IO 라 가짜 시계가 밀지 못한다. 셋이 다 뜬 뒤에 시간을 보낸다.
      while (spawned.calls.length < names.length) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(59_999);
      expect(opened).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect([...(await opening).secrets.unreadable].sort()).toEqual([...names].sort());
    } finally {
      cleanupDir(dir);
    }
  });

  it("D3 정한 시간 안에 답이 없으면 끝내고 실패로 답한다. 바로 앞의 답은 받는다", async () => {
    const late = securityCommand(5000)(["find-generic-password"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect((await late).kind).toBe("failed");

    child = new Child();
    spawned.child = child;
    const inTime = securityCommand(5000)(["find-generic-password"]);
    await vi.advanceTimersByTimeAsync(4900);
    child.emit("close", 0, null);
    expect(await inTime).toEqual({ kind: "exited", code: 0, stdout: "" });
  });

  it("D2 뜨지 못했거나 신호로 끝나면 실패로 답한다", async () => {
    const missing = securityCommand(5000)(["-i"]);
    child.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
    expect(await missing).toEqual({ kind: "failed", reason: "could not start (ENOENT)" });
    const killed = securityCommand(5000)(["-i"]);
    child.emit("close", null, "SIGTERM");
    expect(await killed).toEqual({ kind: "failed", reason: "ended by SIGTERM" });
  });
});
