/**
 * 완료하지 못한 run 을 공용 헬퍼가 그 자리에서, 실제 Gateway 의 기록과 함께 실패시킨다 (T-1498) — run 을 일부러 중단해 본다.
 *
 * 문구를 만드는 규칙은 `scripted-gateway-diagnostics.test.ts` 가 본다. 여기는 로그 이벤트 이름이 실제와 맞는지와,
 * `run()` 이 그 run 을 받은 앱의 기록을 고르는지를 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { connectClient, failureOf } from "../helpers/gateway-boot.js";
import { OWNER_KEY, logsOf, useScriptedGateway } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();

async function launchOwner(options?: Parameters<typeof scripted.launch>[0]) {
  const launched = await scripted.launch(options);
  expect((await launched.client.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
  return launched;
}

describe("run() 의 완료 확인 (T-1498) — 실제 조립", () => {
  it("DG-A9 완료한 run 은 지금처럼 자기 요청만 돌려준다 — 기록을 읽을 수 없는 기동(fileLog)에서도", async () => {
    const { app, client } = await launchOwner({ fileLog: true });
    expect(() => app.logs()).toThrow("fileLog");
    for (let turn = 0; turn < 2; turn += 1) {
      const before = scripted.requests().length;
      const requests = await scripted.run(client, OWNER_KEY);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests).toEqual(scripted.requests().slice(before));
      expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("hi");
    }
  });

  it("DG-A10 중단된 run 은 대본 검사보다 먼저, 그 run 을 받은 앱의 기록과 함께 실패한다", async () => {
    const { app, client } = await launchOwner();
    // Launched last, with a finished run of its own: picking the latest app would show this one's records.
    const other = await launchOwner();
    await scripted.run(other.client, OWNER_KEY);
    const otherRunId = String(logsOf(other.app, "agent.run.accepted").at(-1)?.["runId"]);

    // The second call never goes out, so the script check would fail too if it came first.
    const outcome = scripted
      .run(client, OWNER_KEY, [
        { name: "bash", input: { command: "sleep 25" } },
        { name: "read_file", input: { path: "memory.md" } },
      ])
      .then(
        () => "run 이 완료됐다",
        (error: unknown) => String(error),
      );
    // The shell exists: the first model request arrived and its bash call started.
    await vi.waitFor(() => expect(logsOf(app, "bash.shell.created")).toHaveLength(1), { timeout: 20_000, interval: 50 });
    const runId = String(logsOf(app, "agent.run.accepted").at(-1)?.["runId"]);
    const aborter = await connectClient(app.port);
    scripted.cleanups.push(() => aborter.close());
    expect(failureOf(await aborter.request("agent.abort", { runId }))).toBeUndefined();

    const message = await outcome;
    expect(message).toContain(runId);
    expect(message).toContain("상태 aborted");
    expect(message).toContain("모델 요청 1건");
    for (const event of ["agent.run.accepted", "bash.exec.start", "bash.shell.created", "agent.run.aborted"]) {
      expect(message, event).toMatch(new RegExp(`\\+\\d+ms \\S+ ${event.replaceAll(".", "\\.")} `));
    }
    expect(message).toMatch(/\+\d+ms \S+ 판정$/);
    expect(message).not.toContain("이 run 의 기록을 찾지 못했다");
    expect(message).not.toContain("대본의 도구 호출이");
    expect(message).not.toContain(otherRunId);
    // The app list is per test: the fileLog app of DG-A9 is not asked again.
    expect(message).not.toContain("기록을 읽지 못한 앱");
  });
});
