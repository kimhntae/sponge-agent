/**
 * Gateway 기동 — 조립 전방 참조 셀 중 **기존 기동 e2e가 닿지 않는 것**.
 *
 * 새 프로젝트를 시스템 작업 큐에 붙이는 배선(`project.new` → `onProjectCreated` → `systemJobQueue.addProject`)은
 * 빠져도 RPC 응답·다른 로그는 그대로라 기존 기동 테스트로는 안 보인다 — 큐가 남기는 `system_jobs.project_added` 로 본다.
 * (2026-10-25 T-172 이전엔 maintenance 조각이 채우는 `onProjectCreated` 셀이었고, 크론이 꺼지면 등록되지 않았다.)
 *
 * `runtime`의 프로파일 클로저는 모델 카탈로그 조각이 state 앞에서 만들어 deps 로 넘긴 accessor 를 run 시점에 읽는다
 * (2026-10-27 T-031 이전엔 models 조각이 채우는 `profilesAccessor` 셀이었다). 클로저가 던지면 runtime 이 경고
 * (`agent.run.candidate_chain_failed`·`agent.run.default_model_resolve_failed`)로 삼키고 run 은 계속 돈다 — 그 경고가 없는 것으로 본다.
 * 세 번째 클로저(`resolveContextWindow` — 자동 압축 판정)는 run 이 응답을 받아야 불려 이 e2e 로는 닿지 않는다(통합 TC 몫).
 *
 * 대역: 전역 `fetch`는 Anthropic 호스트를 401로 받는다(키 갈래의 프로파일 캐시 갱신이 밖으로 나가지 않게).
 */
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { runtimeText } from "../../src/app/agent/runtime-text.js";
import { boot, connectClient, failureOf, type Booted, type Frame } from "../helpers/gateway-boot.js";
import { assertRunEndedAs } from "../helpers/scripted-gateway-diagnostics.js";

const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
let fetchSpy: MockInstance<typeof fetch>;

beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    return new Response(
      JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  });
});
afterAll(() => fetchSpy.mockRestore());

const projectAdded = (app: Booted) =>
  app.logs().filter((entry) => entry.event === "system_jobs.project_added");

/** CLI 세션을 붙이고 프로젝트 하나를 만들어, 그 사이 큐에 붙은 기록을 돌려준다. */
async function addedByProjectNew(env: Record<string, string>) {
  const app = await boot(env);
  const client = await connectClient(app.port);
  try {
    await client.request("session.init", { cwd: "/tmp" });
    const before = projectAdded(app).length;
    expect(failureOf(await client.request("project.new", { name: "probe" })), "project.new").toBeUndefined();
    return projectAdded(app).slice(before);
  } finally {
    client.close();
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  }
}

describe("새 프로젝트 → 시스템 작업 큐 — project.new 가 새 프로젝트를 큐에 붙인다", () => {
  it("키 갈래(기본 프로파일 있음): project.new 한 번에 정확히 1번, 증류·구조 점검·일일 요약과 함께 붙는다", async () => {
    expect(await addedByProjectNew({ ANTHROPIC_API_KEY: "sk-ant-fake" })).toEqual([
      expect.objectContaining({ projectId: "probe", jobs: ["distill", "structure-review", "daily-summary"] }),
    ]);
  });

  it("키 없는 기본 구성(기본 프로파일 없음): project.new 는 성공하고 붙지만 모델 작업은 없다", async () => {
    expect(await addedByProjectNew({})).toEqual([expect.objectContaining({ projectId: "probe", jobs: [] })]);
  });
});

describe("카탈로그 accessor 값 전달 — run 이 프로파일 클로저를 부른다", () => {
  it("키 갈래: run 을 한 번 돌려도 후보 체인·기본 모델 해석이 실패 경고를 남기지 않는다", async () => {
    const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" });
    const client = await connectClient(app.port);
    try {
      const attached = await client.request("session.init", { cwd: "/tmp" });
      const sessionKey = String((attached["payload"] as Frame)["sessionKey"]);
      const accepted = await client.request("agent", { sessionKey, message: "hi", maxAttempts: 1, timeoutMs: 15_000 });
      const runId = (accepted["payload"] as Frame)["runId"];
      expect(runId, "run 이 시작돼야 클로저가 불린다").toBeDefined();
      const waited = await client.request("agent.wait", { runId, timeoutMs: 15_000 });
      // This file's fetch double answers Anthropic with 401, so the run ends in an error on purpose. What this case checks is
      // that the profile closures ran without failure warnings, not the run's outcome — the assertion pins that outcome so a
      // run that stalls or fails for another reason surfaces here instead of in the warning checks below.
      assertRunEndedAs(
        { runId: String(runId), waited, judgedAt: new Date().toISOString(), logSources: [() => app.logs()] },
        { status: "error", errorIncludes: runtimeText("ko").authRefused({ kind: "key", provider: "Anthropic" }) },
      );
      const events = app.logs().map((entry) => entry.event);
      expect(events).not.toContain("agent.run.candidate_chain_failed");
      expect(events).not.toContain("agent.run.default_model_resolve_failed");
    } finally {
      client.close();
      await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
      await app.running.dispose();
      app.cleanup();
    }
  }, 60_000);
});
