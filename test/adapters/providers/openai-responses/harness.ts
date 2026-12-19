import { vi } from "vitest";
import { Type } from "@sinclair/typebox";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import {
  OpenAIResponsesAttemptExecutor,
  type OpenAIResponsesExecutorOptions,
} from "../../../../src/adapters/providers/openai-responses/executor.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { streamOf, type StreamEvent } from "../../../fixtures/mock-openai-responses-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

/** The SDK's `responses.create`. Each test file mocks `openai` with a client that calls it. */
export const create = vi.fn();

export type Item = Record<string, unknown>;
export type Request = Record<string, unknown> & { input: Item[] };
/** One model call's answer: the events it streams, or a function that throws what the request fails with. */
export type Answer = readonly StreamEvent[] | (() => never);

export function attemptInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "openai",
    model: "gpt-6-luna",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    ...overrides,
  };
}

/** A tool `echo`: `k: "shot"`/`"png"` shows a picture, `"boom"` throws, anything else answers "ok". */
export function echoRegistry(ran: unknown[] = []): ToolRegistry {
  return {
    listTools: async () => [defineTool("echo", "Echo", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, args) => {
      ran.push(args);
      const { k } = args as { k?: string };
      if (k === "boom") throw new Error("boom");
      if (k !== "shot" && k !== "png") return "ok";
      const mimeType = k === "shot" ? "image/jpeg" : "image/png";
      return new PictureToolResult("Saved", [{ mimeType, data: "QQ==" }], async () => "PAGE-AS-TEXT");
    },
  };
}

/** Answers the model calls in order; the requests are copied as they go out, since the executor's input array grows. */
export function answer(...answers: Answer[]): Request[] {
  const requests: Request[] = [];
  create.mockReset();
  create.mockImplementation(async (params: Request) => {
    const next = answers[requests.length];
    requests.push(structuredClone(params));
    if (next === undefined) throw new Error("no answer left for this request");
    return typeof next === "function" ? next() : streamOf(next);
  });
  return requests;
}

export async function runAttempt(
  answers: Answer[],
  overrides: Partial<AttemptInput> = {},
  options: Partial<OpenAIResponsesExecutorOptions> = {},
) {
  const ran: unknown[] = [];
  const logger = new InMemoryStructuredLogger();
  const requests = answer(...answers);
  const executor = new OpenAIResponsesAttemptExecutor({
    apiKey: "sk-test",
    model: "gpt-6-luna",
    toolPolicy: allowAllPolicy(),
    toolRegistry: echoRegistry(ran),
    logger,
    ...options,
  });
  const result = await Promise.resolve(executor.execute(attemptInput(overrides))).then(
    (output) => ({ output, error: undefined }),
    (error: unknown) => ({ output: undefined, error }),
  );
  const warnings = (event: string) => logger.snapshot().filter((e) => e.level === "warn" && e.event === event);
  return { ...result, requests, ran, warnings };
}

export const badRequest = (message = "no images") => (): never => {
  throw Object.assign(new Error(message), { status: 400 });
};
