/**
 * Provider fallback → 상태바 배지: 크로스 레이어 경로 테스트 (CLI Ambient Status WS-3)
 *
 * 이 파일이 존재하는 이유:
 *
 * WS-3 작업에서 "구현·테스트는 다 있는데 실행 경로가 끊겨 있는" 상황을 두 번 겪었다.
 *   1. fallback 후보가 항상 1개라 `maxAttempts=1` → 두 번째 시도에 도달 불가
 *   2. 후보 확장을 gateway 핸들러에 뒀더니 Telegram·cron 경로가 조용히 빠짐
 * 둘 다 각 구간의 유닛 테스트는 전부 통과하는 상태에서 벌어졌다.
 *
 * 그래서 여기서는 구간이 아니라 **경로 전체**를 잇는다:
 *
 *   runtime fallback 루프 (쓰려던 모델과 답한 모델 비교)
 *     → run-lifecycle이 run.completed emit
 *     → gateway가 agent 이벤트로 push (실제 프레임)
 *     → contracts가 payload 검증 (parseRunCompletedData)
 *     → replReducer가 RUN_END 처리 (lastRunModel·lastRunSubstituted)
 *     → StatusBar가 세그먼트 계산 (computeModelSegment)
 *
 * 어느 한 구간이라도 끊기면 이 테스트가 깨진다.
 *
 * ⚠️ `test/e2e/`가 아니라 unit 스위트에 있는 이유: e2e는 vmForks 풀이라 React
 * 모듈(StatusBar.tsx)을 import하면 "Linked modules must use the same context"로
 * 실패한다. 실제 IO도 없으므로 forks 풀이 맞다.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { createSpongeApp } from "../../../helpers/create-app.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { parseRunCompletedData } from "../../../../src/contracts/gateway/payloads.js";
import { createReplReducer, initialState } from "../../../../src/adapters/channels/cli/components/repl-reducer.js";
import { cliText } from "../../../../src/adapters/channels/cli/cli-text.js";
import { computeModelSegment } from "../../../../src/adapters/channels/cli/components/StatusBar.js";
import type { ModelProfileEntry } from "../../../../src/contracts/gateway/payloads.js";
import type { RunEndSummary } from "../../../../src/adapters/channels/cli/renderer.js";
import { ProfileStore } from "../../../../src/platform/models/profile-store.js";
import { makeTempDir } from "../../../helpers/temp-dir.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

const replReducer = createReplReducer(cliText("ko").repl);

const SESSION = "project:main:cli";

const MODEL_PROFILES: ModelProfileEntry[] = [
  { profileId: "primary", model: "claude-sonnet-5", provider: "anthropic" , isDefault: true },
  { profileId: "backup", model: "gpt-5", provider: "openai" , isDefault: false },
];

/**
 * CLI가 보내는 것과 동일하게 **모델 하나만** 지정해 실행하고,
 * gateway가 내보낸 run.completed 이벤트의 data를 돌려준다.
 */
async function runAndCaptureCompleted(options: {
  failFirstAttempt: boolean;
  /** 기본 모델이 이미 쿨다운이고, 모델을 보내지 않는 run (T-2408) */
  defaultCooledDown?: boolean;
}): Promise<{ data: unknown; modelsTried: string[] }> {
  const modelsTried: string[] = [];
  const logger = new InMemoryStructuredLogger();

  const cooledDown = options.defaultCooledDown === true;
  const storePath = path.join(makeTempDir("sponge-fallback-chain-"), "profiles.json");
  if (cooledDown) {
    fs.writeFileSync(storePath, JSON.stringify({ primary: { profileId: "primary", errorCount: 1, cooldownUntil: Date.now() + 3_600_000 } }));
  }

  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger: logger.child({ component: "runtime" }),
    // 실제 gateway entrypoint가 profilesAccessor로 넘기는 것과 같은 역할.
    // 이게 없으면 후보가 1개로 남아 fallback 자체가 불가능해진다.
    ...(cooledDown ? { profileStore: new ProfileStore(storePath, { cacheTtlMs: 0 }), resolveDefaultModelId: async () => "primary" } : {}),
    listModelProfileIds: async () => MODEL_PROFILES.map((p) => p.profileId),
    attemptExecutor: async (input: { model: string }) => {
      modelsTried.push(input.model);
      if (options.failFirstAttempt && modelsTried.length === 1) {
        throw new Error("primary provider down");
      }
      return { assistantText: "ok" };
    },
  });

  const app = createSpongeApp({
    runtime,
    logger,
    gatewayOptions: { modelProfiles: MODEL_PROFILES },
  });

  await app.client.connect();
  await app.client.request(
    "chat.send",
    // CLI는 `/model` 로 고른 때만 원소 1개짜리 배열을 싣고, 고른 적이 없으면 싣지 않는다 (T-2419)
    { sessionKey: SESSION, message: "ping", ...(cooledDown ? {} : { models: ["primary"] }) },
    { expectFinal: true },
  );

  await new Promise((r) => setTimeout(r, 200));
  const events = app.client.takeEvents("agent") as Array<Record<string, unknown>>;
  const completed = events.find(
    (e) => (e["payload"] as Record<string, unknown>)?.["stream"] === "run.completed",
  );

  return {
    data: (completed?.["payload"] as Record<string, unknown> | undefined)?.["data"],
    modelsTried,
  };
}

/** run.completed data → CLI 상태 → 상태바 세그먼트. CLI가 실제로 하는 일 그대로. */
function toStatusBarSegment(data: unknown, selectedModel: string) {
  const summary = parseRunCompletedData(data);
  const state = replReducer(initialState(), {
    type: "RUN_END",
    summary: summary as RunEndSummary | undefined,
  });
  return {
    summary,
    state,
    segment: computeModelSegment(selectedModel, state.lastRunModel, state.lastRunSubstituted),
  };
}

describe("provider fallback → 상태바 배지 (경로 전체)", () => {
  it("첫 후보 실패 → 두 번째 후보로 성공 → 상태바에 ⚠ fallback 표시", async () => {
    const { data, modelsTried } = await runAndCaptureCompleted({ failFirstAttempt: true });

    // 1) 후보 체인이 실제로 공급됐다 — 두 번째 후보로 넘어갔다
    expect(modelsTried.length).toBeGreaterThan(1);

    // 2) run.completed가 실제로 방출됐고 payload가 계약을 통과한다
    const { summary, state, segment } = toStatusBarSegment(data, "primary");
    expect(summary).toBeDefined();
    expect(summary?.attempt).toBe(2);

    // 3) reducer가 직전 run의 사실을 보관한다
    expect(state.lastRunSubstituted).toBe(true);
    expect(state.lastRunModel).toBe(modelsTried[1]);

    // 4) 상태바가 경고를 켠다 — 표시되는 이름은 실제로 답을 만든 모델이다
    expect(segment).toEqual({ label: modelsTried[1], isFallback: true });
  });

  it("F1 기본 모델이 쿨다운이라 첫 시도부터 대체 모델이 답해도 ⚠ 가 붙는다 (T-2408)", async () => {
    const { data, modelsTried } = await runAndCaptureCompleted({ failFirstAttempt: false, defaultCooledDown: true });

    expect(modelsTried).toEqual(["backup"]);
    const { summary, segment } = toStatusBarSegment(data, "primary");
    expect(summary?.attempt).toBe(1);
    expect(segment).toEqual({ label: "backup", isFallback: true });
  });

  it("정상 실행이면 배지가 뜨지 않고 토큰 갱신도 정상 (평시 회귀 방어)", async () => {
    const { data, modelsTried } = await runAndCaptureCompleted({ failFirstAttempt: false });

    expect(modelsTried).toHaveLength(1);

    const { summary, state, segment } = toStatusBarSegment(data, "primary");
    expect(summary?.attempt).toBe(1);
    expect(segment?.isFallback).toBe(false);

    // 스키마가 실제 payload와 어긋나면 summary가 undefined가 되어 토큰이 멈춘다.
    // 토큰 갱신은 fallback 표시의 카나리아다 — 같은 payload를 타기 때문.
    expect(state.tokenInput).not.toBeNull();
    expect(state.tokenOutput).not.toBeNull();
  });

  it("fallback 이후 정상 run이 오면 배지가 해제된다", async () => {
    const { data: fallbackData } = await runAndCaptureCompleted({ failFirstAttempt: true });
    const { data: normalData } = await runAndCaptureCompleted({ failFirstAttempt: false });

    let state = replReducer(initialState(), {
      type: "RUN_END",
      summary: parseRunCompletedData(fallbackData) as RunEndSummary | undefined,
    });
    expect(computeModelSegment("primary", state.lastRunModel, state.lastRunSubstituted)?.isFallback).toBe(true);

    state = replReducer(state, {
      type: "RUN_END",
      summary: parseRunCompletedData(normalData) as RunEndSummary | undefined,
    });
    expect(computeModelSegment("primary", state.lastRunModel, state.lastRunSubstituted)?.isFallback).toBe(false);
  });
});

/**
 * 화면의 기본 모델: CLI가 WS 연결·models.list 왕복을 기다리는 동안에도 config의 defaultModel은 이미
 * 동기 로드돼 있어(entrypoints/cli/index.ts) 화면에 바로 쓴다. 보내는 모델은 `pickedModel` 이 따로 정한다(T-2419).
 */
describe("initialState — savedModel 시딩으로 첫 메시지 레이스 방지", () => {
  it("savedModel을 주면 카탈로그 응답 전에도 currentModel이 비어있지 않다", () => {
    const state = initialState("cc-claude-sonnet-5");
    expect(state.currentModel).toBe("cc-claude-sonnet-5");
  });

  it("MODELS_RECEIVED는 이미 시딩된 currentModel을 덮어쓰지 않는다", () => {
    const state = replReducer(initialState("cc-claude-sonnet-5"), {
      type: "MODELS_RECEIVED",
      models: MODEL_PROFILES,
      openPicker: false,
    });
    expect(state.currentModel).toBe("cc-claude-sonnet-5");
  });
});
