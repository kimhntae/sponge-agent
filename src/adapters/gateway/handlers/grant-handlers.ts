/**
 * adapters/gateway/handlers/grant-handlers.ts
 *
 * `grants.list` · `grants.revoke` RPC, used by the CLI `/grants` (project-fs-boundary Phase B D-B10,
 * spec PM-13). Telegram runs the same command through the same `OwnerCommandAdmin`.
 *
 * ## Why there is no per-session permission check
 *
 * `bypass.set` checks the target session, but `grants.*` accepts any `sessionKey`. This is not an oversight.
 *  - This RPC cannot widen permissions. It only lists and revokes, and it has no method that
 *    creates approvals.
 *    `bypass.*` checks only the widening direction (`on: true`) and does not check get or turn-off.
 *  - A connection that reaches this point is the owner. Unauthenticated connections are filtered
 *    at the gate in `ws-connection.ts`, and the agent cannot reach the Gateway port because of
 *    the sandbox (`core/security/sandbox-profile.ts`).
 * **If a method that creates approvals is added here,** it needs a target check in
 * `core/security/owner-command-access.ts`, like `bypass.on`.
 */
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";
import { parseGrantRevokeParams, parseRequiredSessionKeyParams } from "../../../contracts/gateway/admin-params.js";
import type { MethodHandler } from "../handler-types.js";
import { GATEWAY_CALLER, answer } from "./owner-command-result.js";
import { invalidRequest } from "./gateway-error.js";

export function buildGrantHandlers(options: { ownerCommands: OwnerCommandAdmin }): Record<string, MethodHandler> {
  const { ownerCommands } = options;
  return {
    "grants.list": async (params: unknown) => {
      const parsed = parseRequiredSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(ownerCommands.listGrants(GATEWAY_CALLER, parsed.value.sessionKey));
    },

    "grants.revoke": async (params: unknown) => {
      const parsed = parseGrantRevokeParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(ownerCommands.revokeGrant(GATEWAY_CALLER, parsed.value.sessionKey, parsed.value.n));
    },
  };
}
