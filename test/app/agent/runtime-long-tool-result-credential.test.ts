// T-2301 — 긴 도구 결과의 1만 자 뒤에 있는 키도 모델 입력·세션 기록 파일·다음 턴의 대화 기록에 남지 않는다.
// 실제 `executeToolCall`·`SpongeAgentRuntime`·`JsonlTranscriptWriter` 를 임시 폴더에서 이어 돌린다. 도구 글과 키는 지어낸 것이다.
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { ConversationListFiles, SessionStoreFiles } from "../../../src/platform/config/sessions/store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../helpers/listed-tools.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const SESSION = "project:main:cli";
const KEY = "sk" + "-" + "a".repeat(24);
const MARK = "[REDACTED:openai_api_key]";
const textWithKey = (at: number, total: number) => `${"x".repeat(at - 1)} ${KEY} `.padEnd(total, "y");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

describe("긴 도구 결과의 뒤쪽 키 (T-2301)", () => {
  it.each<[string, unknown]>([
    ["글 11,800/12,000", textWithKey(11_800, 12_000)],
    ["글 39,800/40,000", textWithKey(39_800, 40_000)],
    ["객체 stdout 11,800/12,000", { stdout: textWithKey(11_800, 12_000), exitCode: 0 }],
  ])("E1 모델 입력·기록 파일·다음 턴 어디에도 키가 없고 가린 표식이 있다: %s", async (_label, result) => {
    const dataDir = makeTempDir("sponge-long-result-key-");
    dirs.push(dataDir);
    const logger = new InMemoryStructuredLogger();
    const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
    const sessionStore = new FileBackedSessionStore(
      { dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() },
      logger,
    );
    const runtime = new SpongeAgentRuntime({ locale: "ko", logger, sessionStore, transcriptWriter: writer });

    let toModel = "";
    const first = runtime.run({
      sessionKey: SESSION,
      message: "질문",
      models: ["model-a"],
      async runAttempt(input) {
        const outcome = await executeToolCall({ id: "call-1", name: "bash", input: { command: "build" } }, input, new AbortController().signal, {
          model: "model-a",
          toolPolicy: allowAllPolicy(),
          toolRegistry: { listTools: listKnownTools, executeTool: async () => result },
        });
        toModel = outcome.text;
        return { assistantText: "끝" };
      },
    });
    await runtime.wait(first.runId, { timeoutMs: 5_000 });

    let nextTurn = "";
    const second = runtime.run({
      sessionKey: SESSION,
      message: "이어서",
      models: ["model-a"],
      runAttempt(input) {
        nextTurn = JSON.stringify(input.history);
        return { assistantText: "답" };
      },
    });
    await runtime.wait(second.runId, { timeoutMs: 5_000 });
    await writer.settle();
    await sessionStore.settleProject("main");

    const sessionId = runtime.getSession(normalizeStoreSessionKey(SESSION))!.sessionId;
    const file = fs.readFileSync(writer.resolvePath(SESSION, sessionId), "utf8");
    for (const [where, text] of Object.entries({ toModel, file, nextTurn })) {
      expect(text, where).toContain(MARK);
      expect(text, where).not.toContain(KEY);
    }
  });
});
