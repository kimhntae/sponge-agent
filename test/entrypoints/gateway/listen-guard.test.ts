import { describe, it, expect } from "vitest";
import { claimPortOrExit, describeListenFailure } from "../../../src/entrypoints/gateway/listen-guard.js";
import type { Locale } from "../../../src/contracts/config/locale.js";

interface Options {
  /** listen 결과 — 오류를 주면 그 값으로 reject한다. */
  listenError?: unknown;
  pidWriteError?: Error;
  /** listen이 끝나지 않는다. */
  pending?: boolean;
  /** stderr 줄의 언어. 기본 en. */
  locale?: Locale;
  /** 기본 3555. */
  port?: number;
}

function harness(options: Options = {}) {
  /** 호출 순서. 로그·stderr·exit도 함께 적는다. */
  const calls: string[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const stderr: string[] = [];
  let release: (() => void) | undefined;
  const run = claimPortOrExit({
    port: options.port ?? 3555,
    locale: options.locale ?? "en",
    whenListening: async () => {
      calls.push("listen-wait");
      if (options.pending) await new Promise<void>((resolve) => (release = resolve));
      if ("listenError" in options) throw options.listenError;
    },
    writePidFile: () => {
      calls.push("write-pid");
      if (options.pidWriteError) throw options.pidWriteError;
    },
    logger: {
      error: (event, fields = {}) => {
        calls.push(`log:${event}`);
        logs.push({ event, fields });
      },
    },
    stderr: (text) => {
      calls.push("stderr");
      stderr.push(text);
    },
    exit: (code) => void calls.push(`exit:${String(code)}`),
  });
  /** 진입점과 같다 — 관문을 지난 뒤에만 나머지를 시작한다. */
  const boot = run.then((claimed) => {
    if (claimed) calls.push("telegram", "maintenance");
    return claimed;
  });
  return { calls, logs, stderr, boot, release: () => release?.() };
}

const inUse = Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:3555"), { code: "EADDRINUSE" });

describe("claimPortOrExit — 포트를 잡은 뒤에만 pid 파일을 쓰고 나머지를 시작한다 (D5·D6)", () => {
  it("T-30 W3 성공하면 listen 대기 → pid 파일 → 후속 순서이고 exit하지 않는다", async () => {
    const h = harness();
    expect(await h.boot).toBe(true);
    expect(h.calls).toEqual(["listen-wait", "write-pid", "telegram", "maintenance"]);
  });

  it("T-31 W4·W5 포트를 못 잡으면 pid 파일을 쓰지 않고 후속을 시작하지 않으며 exit(1) 한 번이다", async () => {
    const h = harness({ listenError: inUse });
    expect(await h.boot).toBe(false);
    expect(h.calls).not.toContain("write-pid");
    expect(h.calls).not.toContain("telegram");
    expect(h.calls).not.toContain("maintenance");
    expect(h.calls.filter((c) => c.startsWith("exit:"))).toEqual(["exit:1"]);
  });

  it("T-32 실패는 구조화 로그 한 건과 stderr 한 줄로 남고, 기록이 exit보다 앞이다", async () => {
    const h = harness({ listenError: inUse });
    await h.boot;
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({ event: "gateway.start_failed", fields: { port: 3555, code: "EADDRINUSE", stage: "listen" } });
    expect(h.stderr).toHaveLength(1);
    expect(h.stderr[0]).toMatch(/3555[\s\S]*already in use by another process[\s\S]*\n$/);
    expect(h.stderr[0]!.match(/\n/g)).toHaveLength(1);
    expect(h.calls.indexOf("log:gateway.start_failed")).toBeLessThan(h.calls.indexOf("exit:1"));
    expect(h.calls.indexOf("stderr")).toBeLessThan(h.calls.indexOf("exit:1"));
  });

  it.each([
    ["EACCES", Object.assign(new Error("listen EACCES"), { code: "EACCES" }), "EACCES"],
    ["EADDRNOTAVAIL", Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }), "EADDRNOTAVAIL"],
    ["code 없는 Error", new Error("boom"), "unknown"],
    ["Error가 아닌 값", "문자열 오류", "unknown"],
    ["code 가 빈 문자열인 Error (T-677 C7)", Object.assign(new Error("boom"), { code: "" }), "unknown"],
  ] as Array<[string, unknown, string]>)("T-33 %s도 같은 처리다 — 부수효과 없이 exit(1), 예외가 새지 않는다", async (_name, error, code) => {
    const h = harness({ listenError: error });
    expect(await h.boot).toBe(false);
    expect(h.calls).not.toContain("write-pid");
    expect(h.calls).not.toContain("telegram");
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]!.fields["code"]).toBe(code);
    expect(h.calls.filter((c) => c.startsWith("exit:"))).toEqual(["exit:1"]);
  });

  it("T-34 D11-7 포트는 잡았는데 pid 파일을 못 쓰면 후속 없이 exit(1)이고 원인이 구분된다", async () => {
    const h = harness({ pidWriteError: new Error("EROFS: read-only file system") });
    expect(await h.boot).toBe(false);
    expect(h.calls).not.toContain("telegram");
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({ event: "gateway.start_failed", fields: { stage: "pid-file" } });
    expect(h.stderr.join("")).toContain("could not write the pid file");
    expect(h.calls.filter((c) => c.startsWith("exit:"))).toEqual(["exit:1"]);
  });

  it("T-35 W3·D11-17 listen이 늦게 끝나면 그대로 진행하고, 끝나지 않으면 관문은 기다릴 뿐 exit하지 않는다", async () => {
    const late = harness({ pending: true });
    await Promise.resolve();
    expect(late.calls).toEqual(["listen-wait"]);
    late.release();
    expect(await late.boot).toBe(true);
    expect(late.calls).toEqual(["listen-wait", "write-pid", "telegram", "maintenance"]);

    const never = harness({ pending: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(never.calls).toEqual(["listen-wait"]);
  });

  it("T-37 W4 실패 경로는 pid 파일을 쓰지도 지우지도 않는다 — 관문에 삭제 통로가 없다", async () => {
    const h = harness({ listenError: inUse });
    await h.boot;
    expect(h.calls).toEqual(["listen-wait", "log:gateway.start_failed", "stderr", "exit:1"]);
  });

  it("원인 문구 — 포트 번호와 사람이 읽을 원인", () => {
    expect(describeListenFailure("en", 3000, inUse)).toBe("port 3000 is already in use by another process (EADDRINUSE)");
    expect(describeListenFailure("en", 80, Object.assign(new Error("x"), { code: "EACCES" }))).toBe("no permission to open port 80 (EACCES)");
    expect(describeListenFailure("en", 3000, new Error("boom"))).toContain("boom");
  });
});

/**
 * T-406 — 시작 실패 줄은 설정 언어를 따른다. 구조화 로그는 영어 그대로.
 * 다섯 입력: ① 사용 중 ② 권한 없음 ③ 그 밖 코드 ④ 코드 없는 오류 ⑤ pid 파일 쓰기 실패.
 */
const FIVE: Array<[string, Options]> = [
  ["① EADDRINUSE", { listenError: inUse }],
  ["② EACCES", { listenError: Object.assign(new Error("listen EACCES"), { code: "EACCES" }) }],
  ["③ EADDRNOTAVAIL", { listenError: Object.assign(new Error("listen EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }) }],
  ["④ 코드 없는 오류", { listenError: new Error("boom") }],
  ["⑤ pid 파일", { pidWriteError: new Error("EROFS: read-only file system") }],
];

describe("T-406 시작 실패 줄의 언어", () => {
  it("T-38 영어 다섯 줄은 바뀌기 전과 바이트가 같다", async () => {
    // 기대값은 변경 전 main 의 listen-guard.ts 리터럴로 같은 입력을 채운 줄이다.
    const expected = [
      "[sponge] Cannot start the Gateway: port 3555 is already in use by another process (EADDRINUSE)\n",
      "[sponge] Cannot start the Gateway: no permission to open port 3555 (EACCES)\n",
      "[sponge] Cannot start the Gateway: could not open port 3555 (EADDRNOTAVAIL)\n",
      "[sponge] Cannot start the Gateway: could not open port 3555 (boom)\n",
      "[sponge] Cannot start the Gateway: could not write the pid file (EROFS: read-only file system)\n",
    ];
    for (const [index, [label, options]] of FIVE.entries()) {
      const h = harness({ ...options, locale: "en" });
      expect(await h.boot, label).toBe(false);
      expect(h.stderr, label).toEqual([expected[index]]);
    }
  });

  it("T-39 한국어 다섯 줄 — 한글, 영어 앞머리 없음, 한 줄, 포트·코드·원문을 싣는다", async () => {
    const mustContain = [["3555", "EADDRINUSE"], ["3555", "EACCES"], ["3555", "EADDRNOTAVAIL"], ["3555", "boom"], ["EROFS: read-only file system"]];
    for (const [index, [label, options]] of FIVE.entries()) {
      const h = harness({ ...options, locale: "ko" });
      expect(await h.boot, label).toBe(false);
      expect(h.stderr, label).toHaveLength(1);
      const line = h.stderr[0]!;
      expect(line, label).toMatch(/[가-힣]/);
      expect(line, label).not.toContain("Cannot start the Gateway");
      expect(line.startsWith("[sponge] "), label).toBe(true);
      expect(line.endsWith("\n"), label).toBe(true);
      expect(line.match(/\n/g), label).toHaveLength(1);
      for (const part of mustContain[index]!) expect(line, label).toContain(part);
      expect(h.calls.filter((c) => c.startsWith("exit:")), label).toEqual(["exit:1"]);
      expect(h.calls.indexOf("log:gateway.start_failed"), label).toBeLessThan(h.calls.indexOf("stderr"));
      expect(h.calls.indexOf("stderr"), label).toBeLessThan(h.calls.indexOf("exit:1"));
    }
    expect(describeListenFailure("ko", 3000, inUse)).toBe("3000 포트를 이미 다른 프로세스가 쓰고 있습니다 (EADDRINUSE)");
  });

  it("T-39b 한국어 — 숫자 뒤에 조사를 붙이지 않는다 (끝소리 모음 3555 · 받침 8080)", async () => {
    for (const port of [3555, 8080]) {
      for (const listenError of [inUse, Object.assign(new Error("x"), { code: "EACCES" }), new Error("boom")]) {
        const h = harness({ listenError, locale: "ko", port });
        await h.boot;
        const line = h.stderr[0]!;
        expect(line).toContain(`${String(port)} 포트`);
        expect(line).not.toMatch(new RegExp(`포트 ${String(port)}[을를]`));
        expect(line).not.toMatch(new RegExp(`${String(port)}[을를]`));
      }
    }
  });

  it("T-40 구조화 로그는 언어와 무관하게 같다", async () => {
    for (const [label, options] of [FIVE[0]!, FIVE[4]!]) {
      const en = harness({ ...options, locale: "en" });
      const ko = harness({ ...options, locale: "ko" });
      await Promise.all([en.boot, ko.boot]);
      expect(ko.logs, label).toEqual(en.logs);
      expect(ko.logs, label).toHaveLength(1);
    }
  });
});
