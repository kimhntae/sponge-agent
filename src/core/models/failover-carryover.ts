/**
 * core/models/failover-carryover.ts
 *
 * Pure function that builds a notice for the next candidate when failover moves to it, listing the
 * tool calls that the previous attempt had already started.
 *
 * A failed attempt's tools are in the transcript (each is recorded as it ends), but the history leaves the run in
 * progress out until it answers (the turn is sent on its own, T-1224); the runtime lists them from the record here
 * instead. The next candidate starts over from the same message, so without this notice the same tools would
 * run again, duplicating side effects such as writes, schedules, and sends.
 *
 * Tool **results are not included**: they may be third-party input, so they must not cross the trust
 * boundary into the message. Only the name and the (truncated) args are shown, so that the model
 * checks the current state first.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";

export type ExecutedToolCall = {
  readonly toolName: string;
  readonly args: unknown;
};

const MAX_LISTED = 10;
const MAX_ARGS_CHARS = 200;

function describeArgs(args: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(args) ?? "";
  } catch {
    text = String(args);
  }
  return text.length > MAX_ARGS_CHARS ? `${text.slice(0, MAX_ARGS_CHARS)}…` : text;
}

/**
 * `toolName` maps an internal name to the one the next candidate's model calls the tool by (the MCP name on
 * claudecode — T-1177); by default names are listed as recorded.
 */
export function buildFailoverCarryoverNotice(
  executed: readonly ExecutedToolCall[],
  toolName: (name: string) => string = (name) => name,
): string {
  if (executed.length === 0) return "";
  const listed = executed.slice(0, MAX_LISTED).map((c) => `- ${toolName(c.toolName)} ${describeArgs(c.args)}`);
  const omitted = executed.length - listed.length;
  if (omitted > 0) listed.push(fillTemplate(MODEL_COPY.messages.failoverCarryover.omitted, { omitted }));
  return [
    MODEL_COPY.messages.failoverCarryover.head,
    ...listed,
    MODEL_COPY.messages.failoverCarryover.instruction,
  ].join("\n");
}
