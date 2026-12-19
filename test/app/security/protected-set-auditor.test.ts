import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProtectedSetAuditor } from "../../../src/app/security/protected-set-auditor.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { resolveAlertTarget } from "../../../src/app/security/security-alert-routing.js";
import type { HookContext } from "../../../src/contracts/hooks/hook-types.js";
import type { StructuredLogger } from "../../../src/platform/observability/structured-logger.js";

/**
 * design.md §4·§5 R-9(오탐/기계적 계약)·R-10(훅 오류가 run을 중단시키지 않음) 검증.
 */

let tmpRoot: string;
let configPath: string;
let hookDir: string;
let errorSpy: ReturnType<typeof vi.fn>;
let warnSpy: ReturnType<typeof vi.fn>;
let logger: StructuredLogger;

function before(runId = "r1"): HookContext {
  return {
    point: "before_run",
    payload: { runId, sessionKey: "project:x:cli:main", sessionId: "conv-1", message: "m" },
  };
}
function after(runId = "r1"): HookContext {
  return {
    point: "after_run",
    payload: { runId, sessionKey: "project:x:cli:main", sessionId: "conv-1", message: "m", status: "completed" },
  };
}

beforeEach(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), "sponge-psa-"));
  configPath = path.join(tmpRoot, "sponge.config.json");
  hookDir = path.join(tmpRoot, "hooks");
  writeFileSync(configPath, JSON.stringify({ a: 1 }), "utf-8");
  mkdirSync(hookDir);
  writeFileSync(path.join(hookDir, "existing.js"), "module.exports = () => {};", "utf-8");
  errorSpy = vi.fn();
  warnSpy = vi.fn();
  logger = {
    info: vi.fn(),
    warn: warnSpy,
    error: errorSpy,
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
    log: vi.fn(),
    snapshot: () => [],
  } as never;
});

afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }));

function auditor() {
  return createProtectedSetAuditor({ locale: "ko", configPaths: [configPath], hookDirs: [hookDir], logger });
}

describe("A-1 변경 없음", () => {
  it("before_run → after_run 사이 아무것도 안 바뀌면 critical 로그 0회", async () => {
    const handler = auditor();
    await handler(before());
    await handler(after());
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("A-2 config 내용 변경", () => {
  it("protected_set.mutated 1회, payload에 path 포함", async () => {
    const handler = auditor();
    await handler(before());
    writeFileSync(configPath, JSON.stringify({ a: 2 }), "utf-8");
    await handler(after());
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "protected_set.mutated",
      expect.objectContaining({ path: configPath, runId: "r1", sessionKey: "project:x:cli:main" }),
    );
  });
});

describe("A-3 훅 파일 신규 생성", () => {
  it("감지 1회 — 생성도 변경으로 본다", async () => {
    const handler = auditor();
    await handler(before());
    writeFileSync(path.join(hookDir, "evil.js"), "malicious", "utf-8");
    await handler(after());
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "protected_set.mutated",
      expect.objectContaining({ path: hookDir }),
    );
  });
});

describe("A-4 훅 파일 삭제", () => {
  it("감지 1회 — 삭제도 변경으로 본다", async () => {
    const handler = auditor();
    await handler(before());
    rmSync(path.join(hookDir, "existing.js"));
    await handler(after());
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe("A-5 before_run 누락", () => {
  it("after_run만 단독으로 들어오면 로그 없이 조용히 반환한다", async () => {
    const handler = auditor();
    await expect(handler(after())).resolves.toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("A-6 대상 부재", () => {
  it("hooks 디렉토리가 애초에 없어도 양쪽 포인트 모두 정상 반환하고 critical 0회", async () => {
    const missingDir = path.join(tmpRoot, "no-such-hooks");
    const handler = createProtectedSetAuditor({
      locale: "ko",
      configPaths: [configPath],
      hookDirs: [missingDir],
      logger,
    });
    await handler(before());
    await handler(after());
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("A-7 읽기 실패에도 run은 계속된다 (R-10)", () => {
  it("스냅샷 대상이 디렉토리인데 파일로 취급돼도 handler는 resolve한다", async () => {
    // configPaths에 디렉토리를 넘긴다 — readFile이 EISDIR로 실패하는 상황을 재현.
    const handler = createProtectedSetAuditor({
      locale: "ko",
      configPaths: [hookDir],
      hookDirs: [hookDir],
      logger,
    });
    await expect(handler(before())).resolves.toBeUndefined();
    await expect(handler(after())).resolves.toBeUndefined();
  });

  it("권한이 없어 읽을 수 없는 파일에도 handler는 resolve한다", async () => {
    const restricted = path.join(tmpRoot, "restricted.json");
    writeFileSync(restricted, "{}", "utf-8");
    try {
      chmodSync(restricted, 0o000);
    } catch {
      // 일부 환경(루트 권한 등)에서는 청크 무시가 안 걸릴 수 있다 — 그래도 handler가
      // resolve하는지는 그대로 확인한다.
    }
    const handler = createProtectedSetAuditor({
      locale: "ko",
      configPaths: [restricted],
      hookDirs: [],
      logger,
    });
    await expect(handler(before())).resolves.toBeUndefined();
    await expect(handler(after())).resolves.toBeUndefined();
    chmodSync(restricted, 0o644);
  });

  it("어떤 상황에서도 throw하지 않는다 — on_tool_call/on_tool_result 포인트는 무시한다", async () => {
    const handler = auditor();
    const toolCallCtx: HookContext = {
      point: "on_tool_call",
      payload: { runId: "r1", sessionKey: "s", sessionId: "conv-1", toolName: "bash", toolInput: {}, attempt: 1, model: "m" },
    };
    await expect(handler(toolCallCtx)).resolves.toBeUndefined();
  });
});

describe("run별 격리", () => {
  it("서로 다른 runId는 서로의 스냅샷에 영향을 주지 않는다", async () => {
    const handler = auditor();
    await handler(before("run-a"));
    await handler(before("run-b"));
    writeFileSync(configPath, "changed", "utf-8");
    await handler(after("run-a"));
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockClear();
    await handler(after("run-b"));
    // run-b도 같은 변경을 감지한다 — 스냅샷이 독립적으로 떴을 뿐, 대상 파일은 공유된다.
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

// ── 도구 정책 파일 대조 + 알림 (2026-09-24 잔여 run §5-6) ──────────────────────
//
// 2026-11-25(T-1506): project.json 권한 필드 대조(A-8·A-9·A-10·A-11·A-12·A-13·A-18·A-19)는 마지막 권한 칸
// (도구 프로파일)과 함께 없어졌다. 알림·실패 격리 케이스는 같은 경로를 `tool-policy.yaml` 변경으로 연다.

const SESSION = "project:x:cli:main";
let toolPolicyPath: string;
let infoSpy: ReturnType<typeof vi.fn>;

function policyAuditor(notify?: (sessionKey: string, text: string) => Promise<void>) {
  return createProtectedSetAuditor({
    locale: "ko",
    configPaths: [configPath, toolPolicyPath],
    hookDirs: [hookDir],
    logger,
    ...(notify ? { notify } : {}),
  });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  toolPolicyPath = path.join(tmpRoot, "tool-policy.yaml");
  writeFileSync(toolPolicyPath, "rules: []\n", "utf-8");
  infoSpy = logger.info as ReturnType<typeof vi.fn>;
});

describe("D5 — 보호 파일 대조", () => {
  it("A-14 tool-policy.yaml 변경 → 알림 1 · error 1", async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    const handler = policyAuditor(notify);
    await handler(before());
    writeFileSync(toolPolicyPath, "rules: [allow-all]\n", "utf-8");
    await handler(after());
    await flush();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toBe(SESSION);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("T1506-C62 run 중 project.json 이 바뀌어도 알리지 않는다 — 프로젝트 설정은 감사 대상이 아니다", async () => {
    const manifestPath = path.join(tmpRoot, "project.json");
    writeFileSync(manifestPath, JSON.stringify({ name: "x", agent: { toolProfile: "readonly" } }), "utf-8");
    const notify = vi.fn().mockResolvedValue(undefined);
    const handler = policyAuditor(notify);
    await handler(before());
    writeFileSync(manifestPath, JSON.stringify({ name: "x", agent: {}, grants: [{ path: "/x" }] }), "utf-8");
    await handler(after());
    await flush();
    expect(notify).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("A-21 알림 텍스트는 바뀐 파일 이름을 말하되 파일 원문·전체 경로를 싣지 않는다", async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    const handler = policyAuditor(notify);
    await handler(before());
    writeFileSync(toolPolicyPath, "rules: []\n# /secret-root\n", "utf-8");
    await handler(after());
    await flush();
    const text = String(notify.mock.calls[0]?.[1]);
    expect(text).toContain("tool-policy.yaml");
    expect(text).not.toContain("/secret-root");
    expect(text).not.toContain(tmpRoot);
  });

  it("A-24 로그 payload에 runId·sessionKey·path가 남는다", async () => {
    const handler = policyAuditor(vi.fn().mockResolvedValue(undefined));
    await handler(before());
    writeFileSync(toolPolicyPath, "rules: [changed]\n", "utf-8");
    await handler(after());
    expect(errorSpy).toHaveBeenCalledWith(
      "protected_set.mutated",
      expect.objectContaining({ runId: "r1", sessionKey: SESSION, path: toolPolicyPath }),
    );
  });
});

describe("D5 — 알림 실패 격리", () => {
  const mutate = async (handler: ReturnType<typeof policyAuditor>) => {
    await handler(before());
    writeFileSync(toolPolicyPath, "rules: [changed]\n", "utf-8");
    return handler(after());
  };

  it("A-15 notify 동기 throw → handler resolve · alert_failed 1", async () => {
    const handler = policyAuditor(() => {
      throw new Error("boom");
    });
    await expect(mutate(handler)).resolves.toBeUndefined();
    await flush();
    expect(warnSpy).toHaveBeenCalledWith("protected_set.alert_failed", expect.objectContaining({ reason: "boom" }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("A-16 notify reject → handler resolve · alert_failed 1", async () => {
    const handler = policyAuditor(() => Promise.reject(new Error("down")));
    await expect(mutate(handler)).resolves.toBeUndefined();
    await flush();
    expect(warnSpy).toHaveBeenCalledWith("protected_set.alert_failed", expect.objectContaining({ reason: "down" }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("A-17 notify 미주입 → handler resolve · alert_unbound", async () => {
    const handler = policyAuditor();
    await expect(mutate(handler)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith("protected_set.alert_unbound", expect.objectContaining({ runId: "r1" }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("A-20 대상은 호출 시점에 해석된다 — 생성 뒤에 붙은 전송 수단이 쓰인다", async () => {
    let late: ((text: string) => void) | undefined;
    const handler = policyAuditor(async (_key, text) => late?.(text));
    const received: string[] = [];
    late = (text) => received.push(text);
    await mutate(handler);
    await flush();
    expect(received).toHaveLength(1);
    expect(infoSpy).toHaveBeenCalledWith("protected_set.alert_sent", expect.objectContaining({ runId: "r1" }));
  });

  it("A-22 notify가 영원히 pending이어도 after_run은 1000ms 안에 끝난다", async () => {
    const handler = policyAuditor(() => new Promise<void>(() => {}));
    const started = Date.now();
    await mutate(handler);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

describe("A-23 경고 대상 라우팅 (resolveAlertTarget)", () => {
  it("크론 세션은 잡 origin으로 보낸다", () => {
    const origin = { channelType: "telegram" as const, sessionKey: "project:daily:tg:123" };
    expect(resolveAlertTarget("project:daily:cron:j1", () => ({ origin }), ALL_CHANNEL_DESCRIPTORS)).toEqual(origin);
  });

  it("잡이 없으면 세션 키에서 추론한다 — Telegram / 그 외 cli", () => {
    expect(resolveAlertTarget("project:x:tg:1", () => undefined, ALL_CHANNEL_DESCRIPTORS)).toEqual({
      channelType: "telegram",
      sessionKey: "project:x:tg:1",
    });
    expect(resolveAlertTarget(SESSION, undefined, ALL_CHANNEL_DESCRIPTORS)).toEqual({ channelType: "cli", sessionKey: SESSION });
  });

  // T-065 — 프로젝트 이름이 tg 인 CLI 세션의 경고가 텔레그램 경로로 가서 대상 복원에 실패하던 키.
  it("프로젝트 이름이 tg 인 CLI 세션은 cli 로, 텔레그램 토픽 키는 원래 키 그대로 telegram 으로", () => {
    expect(resolveAlertTarget("project:tg:cli:main", () => undefined, ALL_CHANNEL_DESCRIPTORS)).toEqual({
      channelType: "cli",
      sessionKey: "project:tg:cli:main",
    });
    expect(resolveAlertTarget("project:daily:tg:-100123:topic:5", undefined, ALL_CHANNEL_DESCRIPTORS)).toEqual({
      channelType: "telegram",
      sessionKey: "project:daily:tg:-100123:topic:5",
    });
  });

  it("잡 origin 이 있으면 키 모양과 무관하게 origin 이 이긴다", () => {
    const origin = { channelType: "telegram" as const, sessionKey: "project:daily:tg:9" };
    expect(resolveAlertTarget("project:tg:cli:main", () => ({ origin }), ALL_CHANNEL_DESCRIPTORS)).toEqual(origin);
  });

  it("주입한 기술자 목록이 판정한다 — 빈 목록이면 텔레그램 키도 cli", () => {
    expect(resolveAlertTarget("project:daily:tg:123", undefined, []).channelType).toBe("cli");
  });
});

// 2026-10-13 — 경고의 문장만 언어를 따른다. 무엇을 감지하고 언제 알리는지는 언어와 무관하다 (design §5 N-30·N-31).
describe("보안 경고의 언어", () => {
  const withLocale = (locale: "ko" | "en", notify: (sessionKey: string, text: string) => Promise<void>) =>
    createProtectedSetAuditor({
      locale,
      configPaths: [configPath, toolPolicyPath],
      hookDirs: [hookDir],
      logger,
      notify,
    });

  /** 설정 파일·도구 정책 파일을 한 run 안에서 바꾼다. */
  async function changeAll(locale: "ko" | "en") {
    const notify = vi.fn().mockResolvedValue(undefined);
    const handler = withLocale(locale, notify);
    await handler(before());
    writeFileSync(configPath, '{"changed":true}', "utf-8");
    writeFileSync(toolPolicyPath, "rules: [changed]\n", "utf-8");
    await handler(after());
    await flush();
    const logs = {
      error: errorSpy.mock.calls.map(([event]) => event),
      warn: warnSpy.mock.calls.map(([event]) => event),
      info: infoSpy.mock.calls.map(([event]) => event),
    };
    return { notify, logs };
  }

  it("N-30 같은 변경이면 알림 횟수·받는 세션·로그가 두 언어에서 같고, 문장만 다르다", async () => {
    const ko = await changeAll("ko");
    errorSpy.mockClear();
    warnSpy.mockClear();
    infoSpy.mockClear();
    writeFileSync(configPath, "{}", "utf-8");
    writeFileSync(toolPolicyPath, "rules: []\n", "utf-8");
    const en = await changeAll("en");

    expect(ko.notify).toHaveBeenCalledTimes(1);
    expect(en.notify).toHaveBeenCalledTimes(1);
    expect(en.notify.mock.calls[0]![0]).toBe(ko.notify.mock.calls[0]![0]);
    expect(en.logs).toEqual(ko.logs);

    const koText = String(ko.notify.mock.calls[0]![1]);
    const enText = String(en.notify.mock.calls[0]![1]);
    expect(koText).toContain("⚠️ 보안 경고: 방금 실행 중에 보호 파일이 바뀌었습니다");
    expect(enText).not.toMatch(/[가-힣]/);
    expect(enText).toContain("⚠️ Security warning");
    // 바뀐 파일의 표지는 두 언어 모두 싣는다 — 경로 전체는 싣지 않는다.
    for (const text of [koText, enText]) {
      expect(text).toContain(path.basename(configPath));
      expect(text).toContain(path.basename(toolPolicyPath));
      expect(text).not.toContain(tmpRoot);
    }
  });

  it("N-31 알림이 실패해도 감사는 끝난다 — 영어 설정에서도 같다", async () => {
    const handler = withLocale("en", () => Promise.reject(new Error("down")));
    await handler(before());
    writeFileSync(toolPolicyPath, "rules: [changed]\n", "utf-8");
    await expect(handler(after())).resolves.toBeUndefined();
    await flush();
    expect(warnSpy).toHaveBeenCalledWith("protected_set.alert_failed", expect.objectContaining({ reason: "down" }));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
