/**
 * T-1862 — the assembled runtime cuts the history window in steps (design 20261204_t1862-resume-history-window §5 W1):
 * past the default limit of 20 turns the attempt's history starts on a step boundary and keeps that start on the
 * next turn, so the claudecode CLI session can be continued.
 */
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import type { PolicyRule } from "../../../../src/contracts/security/tool-policy.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";

describe("기록 창 묶음 조립 (T-1862)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const writers: Array<{ settle(): Promise<void> }> = [];

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-history-window-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    // A finished run's last line may still be queued; a write landing while the folder is removed fails `rmdir` (T-2122).
    for (const writer of writers.splice(0)) await writer.settle();
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  it("W1 기본 한도 20 을 넘은 두 턴이 같은 시작점의 기록을 받는다 — 한 칸씩 밀리지 않는다", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    foundation.wakeSignal.stop();
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      profilesAccessor: {} as never,
      wakeSignal: foundation.wakeSignal,
      installRoot: undefined,
    });
    writers.push(state.transcriptWriter);
    expect(state.projectStore.createProject({ name: "win", tone: "concise and natural." }).ok).toBe(true);
    const seen: Array<AttemptInput["history"]> = [];
    for (let i = 0; i < 22; i++) {
      const { runId } = state.runtime.run({
        sessionKey: "project:win:cli:main",
        message: `q${i}`,
        models: ["model-a"],
        maxAttempts: 1,
        async runAttempt({ history }) {
          seen.push(history);
          return { assistantText: `a${i}` };
        },
      });
      await state.runtime.wait(runId, { timeoutMs: 5_000 });
    }
    const turn21 = seen[20]!;
    const turn22 = seen[21]!;
    // Cut by more than one turn at the first overflow, and the next turn keeps that start and grows by two.
    expect(turn21.find((m) => m.role === "user")?.content).not.toBe("q1");
    expect(turn22.slice(0, turn21.length)).toEqual(turn21);
    expect(turn22).toHaveLength(turn21.length + 2);
  });

  it("PL-13 조립된 runtime 은 pastRunLimit 5 로 낸 run 에 지난 실행을 늘 5건 싣는다 (T-2153)", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    foundation.wakeSignal.stop();
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      profilesAccessor: {} as never,
      wakeSignal: foundation.wakeSignal,
      installRoot: undefined,
    });
    writers.push(state.transcriptWriter);
    expect(state.projectStore.createProject({ name: "past", tone: "concise and natural." }).ok).toBe(true);
    const pastRuns: number[] = [];
    for (let i = 0; i < 8; i++) {
      const { runId } = state.runtime.run({
        sessionKey: "project:past:cli:main",
        message: `q${i}`,
        models: ["model-a"],
        maxAttempts: 1,
        pastToolLines: "trace",
        pastRunLimit: 5,
        async runAttempt({ history }) {
          pastRuns.push(history.filter((m) => m.role === "user").length);
          return { assistantText: `a${i}` };
        },
      });
      await state.runtime.wait(runId, { timeoutMs: 5_000 });
    }
    expect(pastRuns).toEqual([0, 1, 2, 3, 4, 5, 5, 5]);
  });

  it("A1 조립된 runtime 은 sponge 기록 줄을 최근 것만 보낸다 — 10줄 그대로, 11줄·16줄은 6줄 (T-1934)", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    foundation.wakeSignal.stop();
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      profilesAccessor: {} as never,
      wakeSignal: foundation.wakeSignal,
      installRoot: undefined,
    });
    writers.push(state.transcriptWriter);
    expect(state.projectStore.createProject({ name: "rec", tone: "concise and natural." }).ok).toBe(true);
    const recordsSentAfter = async (conversation: string, count: number): Promise<number> => {
      const sessionKey = `project:rec:cli:${conversation}`;
      const ask = async (message: string): Promise<AttemptInput["history"]> => {
        let seen: AttemptInput["history"] = [];
        const { runId } = state.runtime.run({
          sessionKey,
          message,
          models: ["model-a"],
          maxAttempts: 1,
          async runAttempt({ history }) {
            seen = history;
            return { assistantText: `답 ${message}` };
          },
        });
        await state.runtime.wait(runId, { timeoutMs: 5_000 });
        return seen;
      };
      await ask("처음");
      for (let i = 0; i < count; i++) {
        await state.runtime.appendAfterSessionWork(normalizeStoreSessionKey(sessionKey), `예약 결과 ${i}`, `cron-result-cron:j1-${i}`);
      }
      const history = await ask("마지막");
      return history.filter((m) => m.role === "assistant" && m.content.startsWith("예약 결과")).length;
    };
    expect(await recordsSentAfter("ten", 10)).toBe(10);
    expect(await recordsSentAfter("eleven", 11)).toBe(6);
    expect(await recordsSentAfter("sixteen", 16)).toBe(6);
  });

  /** The history the 10th and 11th turn of a tool-using conversation are given, under `globalToolRules`. */
  async function toolHistories(globalToolRules: readonly PolicyRule[]): Promise<{ tenth: string; eleventh: string }> {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    foundation.wakeSignal.stop();
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules,
      locale: foundation.locale,
      profilesAccessor: {} as never,
      wakeSignal: foundation.wakeSignal,
      installRoot: undefined,
    });
    writers.push(state.transcriptWriter);
    expect(state.projectStore.createProject({ name: "trc", tone: "concise and natural." }).ok).toBe(true);
    const seen: string[] = [];
    for (let i = 0; i < 11; i++) {
      const { runId } = state.runtime.run({
        sessionKey: "project:trc:cli:main",
        message: `q${i}`,
        models: ["model-a"],
        maxAttempts: 1,
        async runAttempt({ history, onToolCall, onToolResult }) {
          seen.push(JSON.stringify(history));
          onToolCall?.(`c${i}`, "bash", { i });
          onToolResult?.(`c${i}`, `본문${i} `.repeat(500), false);
          return { assistantText: `a${i}` };
        },
      });
      await state.runtime.wait(runId, { timeoutMs: 5_000 });
    }
    return { tenth: seen[9]!, eleventh: seen[10]! };
  }
  const TRACE = "left out here to save space";

  it("TR-18 조립된 runtime 은 11턴째부터 앞 5턴의 도구 줄을 흔적으로 보낸다 (T-2022)", async () => {
    const { tenth, eleventh } = await toolHistories([]);
    expect(tenth).not.toContain(TRACE);
    expect(eleventh.split(TRACE)).toHaveLength(6);
    expect(eleventh).toMatch(/save space — read it with tool_output, ref [^)]+#1\)/);
    for (let i = 0; i < 10; i++) expect(eleventh.includes(`본문${i} `), `turn ${i}`).toBe(i >= 5);
  });

  it.each<[string, PolicyRule[], boolean]>([
    ["deny tool_output", [{ effect: "deny", tools: ["tool_output"] }], false],
    ["deny tool_*", [{ effect: "deny", tools: ["tool_*"] }], false],
    ["deny *", [{ effect: "deny", tools: ["*"] }], false],
    ["allow tool_output 뒤 deny *", [{ effect: "allow", tools: ["tool_output"] }, { effect: "deny", tools: ["*"] }], true],
    ["deny bash", [{ effect: "deny", tools: ["bash"] }], true],
  ])("TR-19 전역 규칙 %s — 막힌 tool_output 은 흔적도 잘린 줄도 가리키지 않는다", async (_name, rules, readable) => {
    const { eleventh } = await toolHistories(rules);
    expect(eleventh).toContain(TRACE);
    expect(eleventh.includes("tool_output")).toBe(readable);
    expect(/ ref \S+#1\)/.test(eleventh)).toBe(readable);
  });
});
