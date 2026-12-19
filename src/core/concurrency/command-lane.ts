/**
 * core/concurrency/command-lane.ts
 *
 * Runs tasks in the same lane one at a time, in arrival order: a pure in-memory serialization queue.
 * The runtime uses sessionKey as the lane name, so **runs of one session never execute concurrently**.
 *
 * Docs and conversations call this concept "CommandLane", but no symbol has that name;
 * the name to search for is `CommandLaneRegistry`.
 *
 * Messages arriving while a run is in progress are not held anywhere else: each becomes a run at once
 * and waits in this lane (no cap).
 *
 * A lane lives only while it has work: when its queue is empty and nothing is running, `drain` removes it.
 * That cannot open a second concurrent run for the key — the removed lane is idle, and the next `enqueue`
 * makes a fresh lane that starts from the same state (nothing running, nothing queued).
 *
 * Observed through the `health` RPC as counts only (`summarizeLanes`): lane names are sessionKeys, which
 * must not leave the gateway on a status surface.
 */
import type { LaneHealth } from "../../contracts/gateway/payloads.js";

type LaneState<T> = {
  key: string;
  running: boolean;
  queue: Array<{ task: () => Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void }>;
};

export type LaneSnapshot = {
  key: string;
  running: boolean;
  queued: number;
};

/** Lane state as counts; a lane that is waiting on nothing counts for nothing. */
export function summarizeLanes(lanes: readonly LaneSnapshot[]): LaneHealth {
  let running = 0;
  let queued = 0;
  let maxQueued = 0;
  for (const lane of lanes) {
    if (lane.running) running += 1;
    queued += lane.queued;
    maxQueued = Math.max(maxQueued, lane.queued);
  }
  return { running, queued, maxQueued };
}

export class CommandLaneRegistry {
  private readonly lanes = new Map<string, LaneState<unknown>>();

  enqueue<T>(lane: string, task: () => Promise<T>): Promise<T> {
    const state = this.getLane(lane) as LaneState<T>;
    return new Promise<T>((resolve, reject) => {
      state.queue.push({ task, resolve, reject });
      this.drain(state as LaneState<unknown>);
    });
  }

  snapshot(): LaneSnapshot[] {
    return Array.from(this.lanes.values(), (state) => ({
      key: state.key,
      running: state.running,
      queued: state.queue.length,
    }));
  }

  /** Blank lane names fall back to `main`. */
  private getLane(lane: string): LaneState<unknown> {
    const key = lane.trim() || "main";
    const existing = this.lanes.get(key);
    if (existing) {
      return existing;
    }
    const created: LaneState<unknown> = {
      key,
      running: false,
      queue: [],
    };
    this.lanes.set(key, created);
    return created;
  }

  private drain(state: LaneState<unknown>): void {
    if (state.running) {
      return;
    }
    const next = state.queue.shift();
    if (!next) {
      // Idle: forget the lane. The identity check keeps a stale state from removing a newer lane of the same key.
      if (this.lanes.get(state.key) === state) this.lanes.delete(state.key);
      return;
    }
    state.running = true;
    void Promise.resolve()
      .then(() => next.task())
      .then(
        (value) => {
          state.running = false;
          next.resolve(value);
          this.drain(state);
        },
        (error) => {
          state.running = false;
          next.reject(error);
          this.drain(state);
        },
      );
  }
}
