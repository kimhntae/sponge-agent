/**
 * adapters/tools/telegram/message-tools.ts
 *
 * Three tools that let the model act on messages it has already sent.
 *
 * Why there is no `message_id` argument: the model never sees message ids —
 * if it were an argument, the model would invent one. The run context implicitly identifies the target
 * (see `contracts/channels/message-ops.ts`).
 *
 * This file does not import grammy. It only needs the port, so the tools stay the same even when the
 * channel implementation changes.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import {
  DeleteInputSchema,
  EditInputSchema,
  ReactInputSchema,
} from "../../../contracts/channels/message-tool-input.js";
import type { Tool, ToolDefinition, ToolSecurity } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import type { ChannelContext } from "../../../contracts/channels/adapter.js";
import type {
  ChannelMessageOps,
  MessageOpResult,
} from "../../../contracts/channels/message-ops.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

/** Every message tool acts on this turn's Telegram message and leaves nothing behind it. */
const TELEGRAM_MESSAGE_SECURITY: ToolSecurity = {
  mutates: false,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: "telegram",
};

const REACT_TOOL = defineTool("telegram_react", MODEL_COPY.tools.telegram_react, ReactInputSchema, TELEGRAM_MESSAGE_SECURITY);
const EDIT_TOOL = defineTool(
  "telegram_edit_message",
  MODEL_COPY.tools.telegram_edit_message,
  EditInputSchema,
  TELEGRAM_MESSAGE_SECURITY,
);
const DELETE_TOOL = defineTool(
  "telegram_delete_message",
  MODEL_COPY.tools.telegram_delete_message,
  DeleteInputSchema,
  TELEGRAM_MESSAGE_SECURITY,
);

export const TELEGRAM_MESSAGE_TOOLS: ToolDefinition[] = [REACT_TOOL, EDIT_TOOL, DELETE_TOOL];

const NO_RUN: MessageOpResult = {
  ok: false,
  reason: "no active Telegram message for this turn",
};

export type TelegramMessageToolsOptions = {
  ops: ChannelMessageOps;
  getChannelContext: () => ChannelContext;
  logger?: StructuredLogger;
};

class TelegramMessageOps {
  private readonly ops: ChannelMessageOps;
  private readonly getChannelContext: () => ChannelContext;
  private readonly logger: StructuredLogger | undefined;

  constructor(options: TelegramMessageToolsOptions) {
    this.ops = options.ops;
    this.getChannelContext = options.getChannelContext;
    this.logger = options.logger;
  }

  /** The run context names the target message, so every tool needs the run id before anything else. */
  private runId(): string {
    const runId = this.getChannelContext().runId;
    if (!runId) throw toolFailure(NO_RUN);
    return runId;
  }

  async react(input: ToolInput<typeof REACT_TOOL>): Promise<unknown> {
    const runId = this.runId();
    const result = await this.ops.reactToIncoming(runId, input.emoji);
    this.log("telegram.tool.react", runId, result);
    return settled(result);
  }

  async edit(input: ToolInput<typeof EDIT_TOOL>): Promise<unknown> {
    const runId = this.runId();
    const result = await this.ops.replaceOwnMessage(runId, input.text);
    this.log("telegram.tool.edit", runId, result);
    return settled(result);
  }

  async delete(): Promise<unknown> {
    const runId = this.runId();
    const result = await this.ops.deleteOwnMessage(runId);
    this.log("telegram.tool.delete", runId, result);
    return settled(result);
  }

  /** Omits the message body and emoji — conversation content would leak into logs. */
  private log(event: string, runId: string, result: MessageOpResult): void {
    this.logger?.info(event, {
      runId,
      ok: result.ok,
      ...(result.ok ? {} : { reason: result.reason }),
    });
  }
}

/** The three tools, in `TELEGRAM_MESSAGE_TOOLS` order. */
export function createTelegramMessageTools(options: TelegramMessageToolsOptions): Tool[] {
  const ops = new TelegramMessageOps(options);
  return [
    implementTool(REACT_TOOL, { execute: (input) => ops.react(input) }),
    implementTool(EDIT_TOOL, { execute: (input) => ops.edit(input) }),
    implementTool(DELETE_TOOL, { execute: () => ops.delete() }),
  ];
}

/** A message operation that did not happen is a failed call (T-1255); the text is the result the model read before. */
function settled(result: MessageOpResult): MessageOpResult {
  if (!result.ok) throw toolFailure(result);
  return result;
}
