/**
 * adapters/gateway/handlers/browser-handlers.ts
 *
 * `browser.login` · `browser.clear` · `browser.history` RPC, used by the CLI `/browser login <address>` ·
 * `/browser clear` (spec PM-27, T-1471) · `/browser history` (the visit log, T-1501). Telegram runs the same command through the same `OwnerCommandAdmin`, which decides and words everything.
 *
 * Only a key of the owner's own CLI session is accepted — a project session key whose channel the server recorded as
 * CLI/WS, not a scheduled run or a subagent (`core/security/owner-command-access.ts`, the `structure` row). The
 * project comes from the key alone: there is no project parameter, so a caller cannot open or erase another
 * project's login state, or read another project's visit log.
 *
 * No approval is raised: the user is the one opening the login window (no site approval, spec PM-26 is the agent's
 * rule), and the address rules of spec PM-28 still refuse an address inside the user's computer.
 */
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";
import { parseBrowserLoginParams, parseRequiredSessionKeyParams } from "../../../contracts/gateway/admin-params.js";
import type { MethodHandler } from "../handler-types.js";
import { GATEWAY_CALLER, answer } from "./owner-command-result.js";
import { invalidRequest } from "./gateway-error.js";

export function buildBrowserHandlers(options: { ownerCommands: OwnerCommandAdmin }): Record<string, MethodHandler> {
  const { ownerCommands } = options;
  return {
    "browser.login": async (params: unknown) => {
      const parsed = parseBrowserLoginParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(await ownerCommands.browserLogin(GATEWAY_CALLER, parsed.value.sessionKey, parsed.value.url));
    },

    "browser.clear": async (params: unknown) => {
      const parsed = parseRequiredSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(await ownerCommands.browserClear(GATEWAY_CALLER, parsed.value.sessionKey));
    },

    "browser.history": async (params: unknown) => {
      const parsed = parseRequiredSessionKeyParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      return answer(await ownerCommands.browserHistory(GATEWAY_CALLER, parsed.value.sessionKey));
    },
  };
}
