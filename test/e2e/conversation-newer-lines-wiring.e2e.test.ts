/**
 * 더 새 빌드가 쓴 대화 줄의 수 — 실제 Gateway 조립 e2e (T-1752 §5 NL-E1).
 *
 * 자리가 가리키는 대화의 jsonl 에 아는 줄 둘과 `v` 가 더 높은 줄 하나를 둔 뒤, 그 대화를 처음 여는 두 자리 — 새 창의
 * `session.init`(wantsRecent)과 `/resume` 의 `sessions.resume` — 가 그 수를 싣는지 본다. 단위 테스트는 writer·런타임·핸들러를
 * 따로 보고, 여기서는 그 사이의 조립(`load` → 런타임 → `getChatHistory` → 응답)을 본다. CLI 화면의 한 줄은 단위 테스트 몫이다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { transcriptFilePath } from "../../src/platform/config/sessions/transcript-paths.js";
import { SESSION_SWITCHED_EVENT } from "../../src/contracts/gateway/session-switched.js";
import { connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { OWNER_KEY, useScriptedGateway } from "../helpers/scripted-gateway.js";

const scripted = useScriptedGateway();
const payloadOf = (frame: Frame): Frame => (frame["payload"] as Frame | undefined) ?? {};
const AT = "2026-11-29T00:00:00.000Z";

async function waitFor<T>(what: string, probe: () => T | undefined): Promise<T> {
  for (let i = 0; i < 400; i += 1) {
    const value = probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("더 새 빌드가 쓴 대화 줄 (T-1752) — 실제 조립", () => {
  it("T-1752 NL-E1 새 창 session.init 은 recentNewerLines 1·아는 두 줄, 되돌아간 sessions.resume 은 newerLines 1 이고 다른 창 이벤트에도 실린다", async () => {
    const { app, client: first } = await scripted.launch();
    // A seat without wantsRecent: the conversation exists, its record is not read yet.
    expect((await first.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp" }))["ok"]).toBe(true);
    // The id comes from the stored session list, not an RPC: listing conversations fills previews from the record and
    // so reads it before the file below exists.
    const state = dataLayout(app.dataDir).projectState("alpha");
    const sessionId = await waitFor("sessions.json 의 자리", () => {
      if (!fs.existsSync(state.sessionStoreFile)) return undefined;
      const raw = fs.readFileSync(state.sessionStoreFile, "utf8");
      return /"sessionId"\s*:\s*"([^"]+)"/.exec(raw)?.[1];
    });

    const file = transcriptFilePath(sessionId, state.transcriptsDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        { role: "user", text: "지난 질문", runId: "r1", at: AT },
        { role: "assistant", text: "지난 답", runId: "r1", at: AT },
        { v: 99, role: "user", text: "미래 줄", runId: "r9", at: AT },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(""),
    );

    const joining = await connectClient(app.port);
    scripted.cleanups.push(() => joining.close());
    const joined = payloadOf(await joining.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp", wantsRecent: true }));
    expect(joined["recentNewerLines"]).toBe(1);
    expect((joined["recent"] as Frame[]).map((line) => line["text"])).toEqual(["지난 질문", "지난 답"]);

    // A finished run makes the conversation one `/resume` offers after the reset (a conversation without turns is
    // not listed); the count read above stays, since the record is read once per process.
    await scripted.run(first, OWNER_KEY, []);
    expect(failureOf(await first.request("sessions.reset", { sessionKey: OWNER_KEY }))).toBeUndefined();
    const resumed = payloadOf(await first.request("sessions.resume", { sessionKey: OWNER_KEY, sessionId }));
    expect(resumed).toMatchObject({ ok: true, newerLines: 1 });
    expect((resumed["messages"] as Frame[]).slice(0, 2).map((line) => line["text"])).toEqual(["지난 질문", "지난 답"]);
    expect(JSON.stringify(resumed["messages"])).not.toContain("미래 줄");

    const switched = await waitFor("다른 창 resumed", () =>
      joining.frames.find((frame) => frame["event"] === SESSION_SWITCHED_EVENT && payloadOf(frame)["kind"] === "resumed"),
    );
    expect(payloadOf(switched)["newerLines"]).toBe(1);
  });
});
