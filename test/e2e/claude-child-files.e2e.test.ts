/**
 * T-2366 — 실제 조립이 띄운 `claude` 는 MCP 설정과 시스템 프롬프트를 에이전트가 쓸 수 없는 상태 폴더에서 받는다(명세 PM-35).
 * `claude` 는 해 없는 가짜다: 받은 파일의 경로와 권한을 적고 턴마다 답한다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { getDefaultDataLayout } from "../../src/platform/config/default-paths.js";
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

it("PM-35 E1 claude 가 받는 파일은 상태 폴더 아래 소유자 전용이고, 남은 것은 기동 때·쓴 것은 종료 때 지워진다", { timeout: 60_000 }, async () => {
  const places = claudePlaces();
  closers.push(places.cleanup);
  const seen = path.join(places.root, "files");
  fs.writeFileSync(
    path.join(places.abs, "claude"),
    `#!/bin/sh
for a in "$@"; do
  case "$prev" in --mcp-config|--system-prompt-file) /bin/ls -l "$a" >> '${seen}' ;; esac
  prev="$a"
done
answer() { printf '%s\\n' '${INIT}' '${RESULT}'; }
case "$*" in
  *--input-format*) while read -r _; do answer; done ;;
  *) while read -r _; do :; done; answer ;;
esac
`,
    { mode: 0o755 },
  );
  let left = "";
  const app = await boot(
    { CLAUDE_CODE_PROVIDER: "1", PATH: `${places.abs}:/usr/bin:/bin` },
    {
      prepare: () => {
        const dir = getDefaultDataLayout().cliFilesDir;
        fs.mkdirSync(dir, { recursive: true });
        left = path.join(dir, "sponge-mcp-old.json");
        fs.writeFileSync(left, "{}");
      },
    },
  );
  closers.push(app.cleanup);
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
  };
  closers.push(stop);
  expect(fs.existsSync(left)).toBe(false);

  const client = await connectClient(app.port);
  closers.push(() => client.close());
  expect(failureOf(await client.request("project.new", { name: PROJECT }))).toBeUndefined();
  expect(failureOf(await client.request("session.init", { sessionKey: KEY, cwd: "/tmp" }))).toBeUndefined();
  const accepted = await client.request("agent", { sessionKey: KEY, message: "one", maxAttempts: 1, timeoutMs: 20_000 });
  expect(failureOf(accepted)).toBeUndefined();
  const runId = (accepted["payload"] as Frame)["runId"];
  expect((await client.request("agent.wait", { runId, timeoutMs: 20_000 }))["payload"]).toMatchObject({ status: "ok" });

  const dir = path.join(app.dataDir, "state", "cli-files");
  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  // 시스템 프롬프트는 실제 조립에서 늘 파일로 갈 만큼 길다.
  expect(lines.length).toBeGreaterThanOrEqual(2);
  for (const line of lines) {
    expect(line).toMatch(/^-rw-------/);
    expect(line).toContain(` ${dir}${path.sep}sponge-`);
  }
  await stop();
  expect(fs.readdirSync(dir)).toEqual([]);
});
