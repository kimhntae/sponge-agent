/**
 * T-2349 — 사용자 셸의 `PATH` 에 상대·빈 항목이 있어도, 실제 조립이 띄운 `claude` 는 절대 경로 항목만 받는다(명세 PM-35).
 * `claude` 는 해 없는 가짜다: 받은 `PATH` 를 적고 도우미 하나를 이름으로 부른 뒤 턴마다 답한다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { claudeInitLine } from "../helpers/claudecode-mcp.js";
import { boot, connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { claudePlaces } from "../helpers/path-claude.js";

const PROJECT = "alpha";
const KEY = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
const INIT = claudeInitLine({ tools: ["mcp__sponge__bash"] });
const RESULT = JSON.stringify({ type: "result", subtype: "success", result: "ok", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

it("PM-35 E-1·E-2 상대 항목이 있는 셸에서 띄워도 claude 는 절대 경로 항목만 받고, 빠진 항목은 기동에 한 번 남는다", { timeout: 60_000 }, async () => {
  const places = claudePlaces();
  closers.push(places.cleanup);
  const seen = path.join(places.root, "claude-path");
  const answer = `printf '%s\\n' '${INIT}' '${RESULT}'`;
  // 살려 두는 프로세스는 줄마다, 한 번 쓰는 프로세스는 입력이 닫힌 뒤 한 번 답한다.
  fs.writeFileSync(
    path.join(places.abs, "claude"),
    `#!/bin/sh
printf '%s\\n' "$PATH" >> '${seen}'
helper </dev/null
case "$*" in
  *--input-format*) while read -r _; do ${answer}; done ;;
  *) while read -r _; do :; done; ${answer} ;;
esac
`,
    { mode: 0o755 },
  );
  places.put(path.join(places.abs, "helper"), "B");
  const trusted = `${places.abs}:/usr/bin:/bin`;
  const app = await boot({ CLAUDE_CODE_PROVIDER: "1", PATH: `rel::${trusted}` });
  closers.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  const client = await connectClient(app.port);
  closers.push(() => client.close());

  expect(failureOf(await client.request("project.new", { name: PROJECT }))).toBeUndefined();
  const home = path.join(app.dataDir, "projects", PROJECT);
  expect(fs.existsSync(home)).toBe(true);
  places.put(path.join(home, "helper"), "A");
  places.put(path.join(home, "rel", "helper"), "A");
  expect(failureOf(await client.request("session.init", { sessionKey: KEY, cwd: "/tmp" }))).toBeUndefined();
  for (const message of ["one", "two"]) {
    const accepted = await client.request("agent", { sessionKey: KEY, message, maxAttempts: 1, timeoutMs: 20_000 });
    expect(failureOf(accepted)).toBeUndefined();
    const runId = (accepted["payload"] as Frame)["runId"];
    const waited = await client.request("agent.wait", { runId, timeoutMs: 20_000 });
    expect(waited["payload"]).toMatchObject({ status: "ok" });
  }

  expect([...new Set(fs.readFileSync(seen, "utf8").trim().split("\n"))]).toEqual([trusted]);
  expect([...new Set(places.ran())]).toEqual(["B"]);
  const skipped = app.logs().filter((entry) => entry.event === "claudecode.path_entries_skipped");
  expect(skipped).toHaveLength(1);
  expect(skipped[0]).toMatchObject({ level: "warn", entries: ["rel", ""] });
});
