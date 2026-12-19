/**
 * adapters/gateway/handlers/bypass-handlers.ts
 *
 * `bypass.get` · `bypass.set` RPC, used by the CLI `/bypass [on|off]` (spec PM-14, 2026-09-28).
 * Telegram runs the same command through the same `OwnerCommandAdmin`.
 *
 * `bypass.set on` accepts **WS (CLI) session keys only**: the CLI cannot send a Telegram session key to
 * turn on bypass for that session (decision B). The channel is the runtime record the server observed,
 * not the client's claim, and a session the server never saw is refused, fail-closed — the rule is in
 * `core/security/owner-command-access.ts`.
 */
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";
import { parseBypassSetParams, parseRequiredSessionKeyParams } from "../../../contracts/gateway/admin-params.js";
import type { MethodHandler } from "../handler-types.js";
import { GATEWAY_CALLER, answer } from "./owner-command-result.js";
import { invalidRequest } from "./gateway-error.js";

export function buildBypassHandlers(options: { ownerCommands: OwnerCommandAdmin }): Record<string, MethodHandler> {
  const { ownerCommands } = options;
  return {
    "bypass.get": async (params: unknown) => {
      const parsed = parseRequiredSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(ownerCommands.getBypass(GATEWAY_CALLER, parsed.value.sessionKey));
    },

    "bypass.set": async (params: unknown) => {
      const parsed = parseBypassSetParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(ownerCommands.setBypass(GATEWAY_CALLER, parsed.value.sessionKey, parsed.value.on));
    },
  };
}
