/**
 * adapters/gateway/browser-origin.ts
 *
 * Whether to accept a WebSocket connection, judged from its `Origin` header.
 *
 * ⚠️ **Why the check exists**: the gateway unconditionally trusts loopback connections (D16). A web page
 * open in any browser tab on this machine can connect to `ws://127.0.0.1:<port>` — WebSocket is not
 * subject to CORS, so the browser does not block it, and the page would inherit that owner trust. The
 * server has to refuse it.
 *
 * **Why every `Origin` is refused**: the gateway serves no page (the read-only dashboard was removed,
 * T-2091), so no legitimate browser client exists. Browsers always send `Origin` on a WebSocket upgrade;
 * non-browser clients (the `ws` library the CLI uses) send none. Rejecting `undefined` would break the CLI.
 *
 * Kept as a pure function so this trust boundary is verifiable without starting a server.
 */
export function isAllowedOrigin(origin: string | undefined): boolean {
  return origin === undefined;
}
