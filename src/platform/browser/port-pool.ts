/**
 * platform/browser/port-pool.ts
 *
 * The control ports a project Chrome may listen on (T-046 D2). Picked once at gateway start — the OS hands out
 * free loopback ports, which are closed again and kept as the pool — because the shell sandbox's port rules are
 * fixed when a shell starts: only ports known at boot can be denied to every shell without a gap.
 *
 * A project takes a free slot when its Chrome starts and gives it back when Chrome closes. When every slot is
 * taken, the next project is told so; no other project's Chrome is closed to make room.
 */
import net from "node:net";

/** How many project Chromes may run at once. One number, read by the pool and the sandbox rules alike. */
export const BROWSER_CONTROL_PORT_COUNT = 4;

/** Asks the OS for `count` distinct free loopback ports (bind to 0, read the port, close). */
export async function reserveLoopbackPorts(count: number): Promise<number[]> {
  const servers: net.Server[] = [];
  try {
    const ports: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const server = net.createServer();
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("loopback listen returned no port");
      ports.push(address.port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}

/** Whether nothing listens on `port` at 127.0.0.1 right now (a bind succeeds). */
export function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export class BrowserPortPool {
  private readonly holders = new Map<number, string>();

  constructor(readonly ports: readonly number[]) {}

  /** A free port for `owner` (the one it holds already, if any), or null when every slot is taken. */
  take(owner: string): number | null {
    for (const [port, holder] of this.holders) if (holder === owner) return port;
    const free = this.ports.find((port) => !this.holders.has(port));
    if (free === undefined) return null;
    this.holders.set(free, owner);
    return free;
  }

  release(owner: string): void {
    for (const [port, holder] of this.holders) if (holder === owner) this.holders.delete(port);
  }
}
