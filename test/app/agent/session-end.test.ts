import { describe, expect, it } from "vitest";
import { createSessionEnd, type SessionEndPorts, type SessionEndReason } from "../../../src/app/agent/session-end.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const KEY = normalizeStoreSessionKey("project:news:cli:main");
// T-1878: 브라우저 창 다음에 provider 세션(claudecode CLI 기록) 지우기가 붙는다.
const STEPS = ["grants", "bypass", "executor", "shell", "browser", "provider-sessions"] as const;
type Step = (typeof STEPS)[number];

/**
 * 단계마다 호출을 적는 대역. `fail` 에 든 단계는 throw(동기 단계는 동기 throw, provider 세션은 async 라 reject),
 * `reject` 에 든 단계(셸·브라우저 창)는 비동기 reject.
 */
function makePorts(opts: { fail?: readonly Step[]; rejectShell?: boolean; rejectBrowser?: boolean } = {}) {
  const calls: string[] = [];
  const logger = new InMemoryStructuredLogger();
  const record = (step: Step, key: string): void => {
    calls.push(`${step}:${key}`);
    if (opts.fail?.includes(step)) throw new Error(`${step} boom`);
  };
  const ports: SessionEndPorts = {
    grants: { clearSession: (key) => record("grants", key) },
    bypass: { clearSession: (key) => record("bypass", key) },
    forgetExecutorSession: (key) => record("executor", key),
    closeShell: async (key) => {
      record("shell", key);
      if (opts.rejectShell) throw new Error("shell boom");
    },
    closeBrowserWindow: async (key) => {
      record("browser", key);
      if (opts.rejectBrowser) throw new Error("browser boom");
    },
    endProviderSessions: async (key) => record("provider-sessions", key),
    logger,
  };
  const failures = () => logger.snapshot().filter((entry) => entry.event === "session.end.cleanup_failed");
  return { ports, calls, failures };
}

describe("createSessionEnd (T-1214)", () => {
  it("clears grants, bypass, executor state and shell for the key — 이유와 무관하게 각 1회", async () => {
    for (const reason of ["reset", "delete", "project-removed", "job-removed"] as const satisfies readonly SessionEndReason[]) {
      const { ports, calls, failures } = makePorts();
      await createSessionEnd(ports)(KEY, reason);
      expect(calls).toEqual(STEPS.map((step) => `${step}:${KEY}`));
      expect(failures()).toHaveLength(0);
    }
  });

  it("C15 T-1257 실행기에는 끝난 이유를 그대로 넘긴다 — 키가 다시 오는지가 실행기가 거둘지를 정한다", async () => {
    for (const reason of ["reset", "delete", "project-removed", "job-removed"] as const satisfies readonly SessionEndReason[]) {
      const received: [string, SessionEndReason][] = [];
      const { ports } = makePorts();
      await createSessionEnd({ ...ports, forgetExecutorSession: (key, why) => void received.push([key, why]) })(KEY, reason);
      expect(received).toEqual([[KEY, reason]]);
    }
  });

  it("a failing step does not stop the others — 실패 단계마다 cleanup_failed 1건", async () => {
    for (const failing of STEPS) {
      const { ports, calls, failures } = makePorts(
        failing === "shell" ? { rejectShell: true } : failing === "browser" ? { rejectBrowser: true } : { fail: [failing] },
      );
      await createSessionEnd(ports)(KEY, "reset");
      expect(calls).toEqual(STEPS.map((step) => `${step}:${KEY}`));
      expect(failures()).toHaveLength(1);
      expect(failures()[0]).toMatchObject({ level: "warn", step: failing, reason: "reset", error: `${failing} boom` });
    }
  });

  it("never rejects — 모든 단계가 실패해도 resolve 하고 단계마다 1건씩 남긴다", async () => {
    const { ports, failures } = makePorts({
      fail: ["grants", "bypass", "executor", "provider-sessions"],
      rejectShell: true,
      rejectBrowser: true,
    });
    await expect(createSessionEnd(ports)(KEY, "delete")).resolves.toBeUndefined();
    expect(failures().map((entry) => entry.step)).toEqual([...STEPS]);
  });

  it("셸 닫기가 끝나야 resolve 한다", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { ports } = makePorts();
    let done = false;
    const pending = createSessionEnd({ ...ports, closeShell: () => gate })(KEY, "reset").then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(done).toBe(false);
    release();
    await pending;
    expect(done).toBe(true);
  });

  it("같은 키로 두 번 불러도 던지지 않는다", async () => {
    const { ports, failures } = makePorts();
    const end = createSessionEnd(ports);
    await end(KEY, "reset");
    await end(KEY, "reset");
    expect(failures()).toHaveLength(0);
  });

  it("로그에 세션 키를 싣지 않는다 (A-06 — 키에 프로젝트 이름이 들어 있다)", async () => {
    const { ports, failures } = makePorts({ fail: ["grants"] });
    await createSessionEnd(ports)(KEY, "reset");
    expect(JSON.stringify(failures())).not.toContain("news");
  });

  it("PM-26 T-1514 브라우저 창은 셸 다음에 그 키로 닫힌다 — 앞 단계가 던져도 닫는다", async () => {
    for (const reason of ["reset", "delete", "project-removed", "job-removed"] as const satisfies readonly SessionEndReason[]) {
      const { ports, calls } = makePorts({ fail: ["grants", "executor"], rejectShell: true });
      await createSessionEnd(ports)(KEY, reason);
      expect(calls.filter((call) => call.startsWith("browser:"))).toEqual([`browser:${KEY}`]);
      // T-1878: 브라우저 창 뒤에는 provider 세션 지우기 하나만 온다.
      expect(calls.at(-2)).toBe(`browser:${KEY}`);
    }
  });

  it("C10 T-1878 네 경우 모두 provider 세션 지우기를 그 키·이유로 한 번, 브라우저 창 다음에 부른다", async () => {
    for (const reason of ["reset", "delete", "project-removed", "job-removed"] as const satisfies readonly SessionEndReason[]) {
      const received: [string, SessionEndReason][] = [];
      const { ports, calls } = makePorts();
      await createSessionEnd({
        ...ports,
        endProviderSessions: async (key, why) => {
          calls.push(`provider-sessions:${key}`);
          received.push([key, why]);
        },
      })(KEY, reason);
      expect(received).toEqual([[KEY, reason]]);
      expect(calls.slice(-2)).toEqual([`browser:${KEY}`, `provider-sessions:${KEY}`]);
    }
  });

  it("C8 T-1878 provider 세션 지우기가 reject 해도 다른 단계는 모두 돌고 provider-sessions 로 남는다", async () => {
    const { ports, calls, failures } = makePorts();
    const end = createSessionEnd({ ...ports, endProviderSessions: () => Promise.reject(new Error("rm boom")) });
    await expect(end(KEY, "project-removed")).resolves.toBeUndefined();
    expect(calls).toEqual(STEPS.filter((s) => s !== "provider-sessions").map((step) => `${step}:${KEY}`));
    expect(failures()).toEqual([
      expect.objectContaining({ level: "warn", step: "provider-sessions", reason: "project-removed", error: "rm boom" }),
    ]);
  });

  it("C9 T-1878 provider 세션 지우기가 동기로 던져도 같다", async () => {
    const { ports, calls, failures } = makePorts();
    const end = createSessionEnd({
      ...ports,
      endProviderSessions: () => {
        throw new Error("sync boom");
      },
    });
    await expect(end(KEY, "reset")).resolves.toBeUndefined();
    expect(calls).toEqual(STEPS.filter((s) => s !== "provider-sessions").map((step) => `${step}:${KEY}`));
    expect(failures()).toEqual([expect.objectContaining({ step: "provider-sessions", error: "sync boom" })]);
  });
});
