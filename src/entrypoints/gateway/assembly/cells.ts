/**
 * entrypoints/gateway/assembly/cells.ts
 *
 * The forward-reference cells of Gateway assembly: a one-page map of which piece waits (`get`/`require`) and
 * which piece fills (`set`) each cell. `start.ts` creates the cells and hands each one to both the piece that
 * uses it and the piece that fills it. Each piece's header comment lists the cells it waits on and fills.
 * A cell is only for a value an **earlier** piece needs from a **later** one. A value a piece already has
 * comes in deps, and a value built further down in the same piece is read through a local closure.
 *
 * | Cell | Filling piece | Waiting piece |
 * |---|---|---|
 * | `sessionExecutor` | session-executor | mcp-router (MCP `resolveSession`) · approvals (`/grants` "not applied" marks) · system-jobs (live sessions for the state retention) |
 * | `gateway` | gateway-core | approvals (approval surface) · system-jobs (idle recheck · activity broadcast) · out-of-band (out-of-band delivery) |
 * | `wsServer` | listen | gateway-core (shutdown `release`) |
 * | `ownerCommands` | gateway-core | session-executor (the agent's project tools, read at call time) |
 *
 * Why these stay: the router needs the MCP server's port, so MCP starts before the executor
 * (`sessionExecutor`); the gateway takes the executor, which takes the approval router, which pushes approvals
 * to the gateway (`gateway`); listen builds the WS server from the gateway, whose shutdown closes it
 * (`wsServer`); the owner command service reads session trust from the executor, whose project tools call that
 * service (`ownerCommands`). Removing `wsServer` would need listen to register its close step into the shutdown, which
 * spreads the fixed `release` order over two files to replace one cell with another late binding.
 *
 * If the order is wrong (a waiting piece runs **before** its filling piece), `require` throws, naming the
 * cell. Instead of starting up and failing only on one path, the problem shows up immediately.
 */
import type { InMemoryWsGateway } from "../../../adapters/gateway/in-memory-ws-gateway.js";
import type { WsServerAdapter } from "../../../adapters/gateway/ws-server.js";
import type { SessionAwareExecutorBundle } from "../../../app/bootstrap/session-executor.js";
import type { LateBound } from "./late-bound.js";
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";

export interface GatewayCells {
  readonly sessionExecutor: LateBound<SessionAwareExecutorBundle>;
  readonly gateway: LateBound<InMemoryWsGateway>;
  readonly wsServer: LateBound<WsServerAdapter>;
  readonly ownerCommands: LateBound<OwnerCommandAdmin>;
}
