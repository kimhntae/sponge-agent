/**
 * entrypoints/gateway/exit-on-invalid-tool-policy.ts
 *
 * Startup failure handling for an invalid tool policy config (`tool-policy.yaml`): writes the reason to
 * stderr and exits with the config-error exit code, which the service definition does not revive
 * (`CONFIG_ERROR_EXIT_CODE` in `core/daemon/service-definition.ts`) — a wrong policy does not heal by restarting.
 *
 * The decision to end the process belongs to the entrypoint, so it lives here. Security bundle assembly
 * (`app/bootstrap/security.ts`) only throws errors. Any other error is not swallowed; it is rethrown.
 *
 * `io` is the boot host's stderr and exit (`GatewayHost`), the same path a corrupt config ends through
 * (`start.ts`): nothing here reaches `process` itself, so a test's stand-in sees the whole exit. When a stand-in
 * `exit` returns, the original error is rethrown so assembly still stops.
 */
import { CONFIG_ERROR_EXIT_CODE } from "../../core/daemon/service-definition.js";
import { ToolPolicyValidationError } from "../../platform/config/tool-policy-config.js";

export function exitOnInvalidToolPolicy(
  err: unknown,
  io: { readonly write: (text: string) => void; readonly exit: (code: number) => void },
): never {
  if (err instanceof ToolPolicyValidationError) {
    io.write(`[error] ${err.message}\n`);
    io.exit(CONFIG_ERROR_EXIT_CODE);
  }
  throw err;
}
