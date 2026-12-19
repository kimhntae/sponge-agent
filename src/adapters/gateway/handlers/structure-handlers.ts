/**
 * adapters/gateway/handlers/structure-handlers.ts
 *
 * `structure.show` · `structure.apply` · `structure.reject` · `structure.undo` · `structure.rename` RPC, used by the CLI
 * `/structure` command (spec WM-04). Telegram runs the same command through the same `OwnerCommandAdmin`.
 * Each method returns `{ text }`: the service decides and words everything, so the two channels cannot
 * drift apart in what a command means.
 *
 * ## Which session keys are accepted
 *
 * Only a key of the owner's own CLI session: a project session key whose channel the server recorded
 * as `cli` (attach records it when no run has recorded a channel), and not a scheduled run or a subagent
 * (`core/security/owner-command-access.ts`). The project comes **from the key alone** — there is no
 * project parameter, so a caller cannot name another project's proposal.
 *
 * ## Why there is no session trust check
 *
 * These methods do not widen permissions. They carry out, inside one project folder, a plan the
 * harness itself stored after checking it, or put it back. A connection that reaches this point is
 * the owner: unauthenticated connections are filtered at the gate in `ws-connection.ts`, and the
 * agent cannot reach the Gateway port because of the sandbox (the same grounds as `grant-handlers.ts`).
 *
 * None of these methods raises an approval request (spec PM-02: inside the project folder nothing is asked).
 */
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";
import {
  parseRequiredSessionKeyParams,
  parseStructureApplyParams,
  parseStructureRenameParams,
} from "../../../contracts/gateway/admin-params.js";
import type { StructureCommand } from "../../../contracts/projects/structure-review.js";
import type { MethodHandler } from "../handler-types.js";
import { GATEWAY_CALLER, answer } from "./owner-command-result.js";
import { invalidRequest } from "./gateway-error.js";

export function buildStructureHandlers(options: { ownerCommands: OwnerCommandAdmin }): Record<string, MethodHandler> {
  const { ownerCommands } = options;
  const run = (sessionKey: string, command: StructureCommand) => answer(ownerCommands.structure(GATEWAY_CALLER, sessionKey, command));
  const keyed = (params: unknown): string => {
    const parsed = parseRequiredSessionKeyParams(params);
    if (!parsed.ok) throw invalidRequest(parsed.reason);
    return parsed.value.sessionKey;
  };

  return {
    "structure.show": async (params: unknown) => run(keyed(params), { kind: "show" }),

    "structure.apply": async (params: unknown) => {
      const parsed = parseStructureApplyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const { sessionKey, numbers } = parsed.value;
      return run(sessionKey, numbers ? { kind: "apply", numbers } : { kind: "apply" });
    },

    "structure.reject": async (params: unknown) => run(keyed(params), { kind: "reject" }),

    "structure.undo": async (params: unknown) => run(keyed(params), { kind: "undo" }),

    "structure.rename": async (params: unknown) => {
      const sessionKey = keyed(params);
      const parsed = parseStructureRenameParams(params);
      // A number or path that does not parse still goes through the same access rules as every other method; the
      // service then answers it with its own text (out of range, or a path it cannot use). The CLI parses before it
      // sends, so only a hand-made call carries one.
      const { number, to } = parsed.ok ? parsed.value : { number: 0, to: "" };
      return run(sessionKey, { kind: "rename", number, to });
    },
  };
}
