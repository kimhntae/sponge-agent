import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile } from "../fs/json-file.js";
import { calculateCooldownMs, isInCooldown } from "../../core/models/backoff.js";
import type { ProfileState } from "../../contracts/models/profile-state.js";
import { profileStateFileFormat } from "../../contracts/models/profile-state.js";
import type { FailoverReason } from "../../core/models/failover.js";
import { errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { WriteFailureCount } from "../observability/write-failure-count.js";

// ---------------------------------------------------------------------------
// ProfileStore
//
// Tracks per-profile health state (errorCount, cooldowns) and
// persists it to a JSON file.  Uses a Promise-chain queue so concurrent
// reads/writes for the same store file don't corrupt state.
//
// Every clock read (cooldown, cache TTL) goes through `nowMs`, so one injected clock decides
// them all; a partly injected clock would record cooldowns on one timeline and compare on another.
//
// A broken file reads as the empty state and is **not** written over blindly: each queued write reads
// the file again, moves a broken one aside to `<file>.corrupt-<ms>` first, and skips the write when the
// file cannot be read at all (`platform/fs/json-file.ts` write policy).
// ---------------------------------------------------------------------------


const DEFAULT_CACHE_TTL_MS = 30_000;

type Cache = { data: Record<string, ProfileState>; loadedAt: number };

export class ProfileStore {
  private readonly storePath: string;
  private cache: Cache | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly cacheTtlMs: number;
  private readonly logger: StructuredLogger | undefined;
  private readonly nowMs: () => number;
  /** Writes whose state never reached the disk (refused or thrown) since start; `status` reports it (T-1582). */
  private readonly writeFailures: WriteFailureCount | undefined;

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }

  constructor(
    storePath: string,
    options?: {
      cacheTtlMs?: number;
      logger?: StructuredLogger;
      nowMs?: () => number;
      /** Where writes that never reached the disk are counted; the Gateway hands the one its status board reads. */
      writeFailures?: WriteFailureCount;
    },
  ) {
    this.storePath = storePath;
    this.logger = options?.logger;
    this.cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.writeFailures = options?.writeFailures;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  getState(profileId: string): ProfileState {
    const store = this.load();
    return store[profileId] ?? { profileId, errorCount: 0 };
  }

  isAvailable(profileId: string): boolean {
    const state = this.getState(profileId);
    const now = this.nowMs();
    const inCooldown =
      isInCooldown(state.cooldownUntil, now) || isInCooldown(state.billingCooldownUntil, now);
    return !inCooldown;
  }

  /**
   * Sort profileIds so available profiles (no cooldown, in the received order)
   * come first, followed by cooldown profiles ordered by soonest expiry.
   *
   * `preferred` (the model the caller **explicitly specified**; `runtime` passes it only when
   * `chat.send` gave an actual model name, and not for the `"default"` sentinel) is
   * **always pinned to the front, even during cooldown**. Reason: cooldown is a priority hint
   * among candidates, not a veto over the user's choice. When the primary is on cooldown after
   * a transient failure (503, timeout) and the user picks that model again via `/model`, attempt 1
   * used to be pinned to the fallback; this was fixed on 2026-09-05. If the preferred model stays
   * down, each run fails once on that model and then normal failover continues. The conversation
   * is told once that another model answers and why (T-2403); every failover is in the `agent.run.failover`
   * log. Cooldown ordering applies among the candidates other than preferred.
   *
   * Among available (non-cooldown) candidates the received order is kept as is: the declared
   * order (`models.fallbacks`) is the attempt order, and only cooldown moves a candidate back
   * (cooled-down ones go last, soonest expiry first). Usage history does not reorder anything.
   *
   * `opts.pinDuringCooldown` (default `true`): whether the "pinned even during cooldown" rule applies.
   * An explicit `/model` choice uses `true` (user intent over availability, #169). The config
   * `defaultModel` uses `false`: if that model is on cooldown due to a rate limit, attempt 1 yields
   * to another candidate, so attempt 1 is not wasted on a cooled-down model. If the config default
   * is available, it still becomes the head.
   */
  sortByAvailability(
    profileIds: string[],
    preferred?: string,
    opts?: { pinDuringCooldown?: boolean },
  ): string[] {
    const pinDuringCooldown = opts?.pinDuringCooldown ?? true;
    const now = this.nowMs();
    const store = this.load();

    const rest = [...profileIds];
    const head: string[] = [];
    if (preferred !== undefined && rest.includes(preferred)) {
      const ps = store[preferred] ?? { profileId: preferred, errorCount: 0 };
      const preferredExpiry = Math.max(ps.cooldownUntil ?? 0, ps.billingCooldownUntil ?? 0);
      const preferredAvailable = preferredExpiry <= now;
      if (pinDuringCooldown || preferredAvailable) {
        rest.splice(rest.indexOf(preferred), 1);
        head.push(preferred);
      }
      // pinDuringCooldown=false && cooldown → leave the head empty and keep it in rest.
      // The sort below places preferred with the other cooldown candidates, ordered by expiry.
    }

    const sortedRest = rest.sort((a, b) => {
      const sa = store[a] ?? { profileId: a, errorCount: 0 };
      const sb = store[b] ?? { profileId: b, errorCount: 0 };

      const aExpiry = Math.max(sa.cooldownUntil ?? 0, sa.billingCooldownUntil ?? 0);
      const bExpiry = Math.max(sb.cooldownUntil ?? 0, sb.billingCooldownUntil ?? 0);

      const aAvail = aExpiry <= now;
      const bAvail = bExpiry <= now;

      if (aAvail && !bAvail) return -1;
      if (!aAvail && bAvail) return 1;
      if (!aAvail && !bAvail) return aExpiry - bExpiry; // soonest expiry first

      // Both available — keep the received order (Array.sort is stable). The chain order is decided
      // once by `buildCandidateChain` (chosen model, `models.fallbacks` as declared, list rest); a
      // usage-history re-sort would swap the declared fallbacks from run to run (T-1352).
      return 0;
    });

    return [...head, ...sortedRest];
  }

  /**
   * A successful attempt is the model's health signal: it resets the error streak and lifts the regular
   * cooldown early. The billing cooldown is left alone (a success does not prove the billing problem is fixed).
   * No usage time is recorded — nothing orders candidates by recent use since T-1352; a field an old file still
   * holds is carried along unread (the entry object is open).
   */
  markSucceeded(profileId: string): void {
    this.enqueueWrite((store) => {
      const existing = store[profileId] ?? { profileId, errorCount: 0 };
      store[profileId] = {
        ...existing,
        profileId,
        errorCount: 0,
        cooldownUntil: undefined,
      };
    });
  }

  markFailure(profileId: string, reason: FailoverReason): void {
    this.enqueueWrite((store) => {
      const existing = store[profileId] ?? { profileId, errorCount: 0 };
      const newCount = existing.errorCount + 1;
      const isBilling = reason === "billing";
      const cooldownMs = calculateCooldownMs(newCount, isBilling);
      const until = this.nowMs() + cooldownMs;

      store[profileId] = {
        ...existing,
        profileId,
        errorCount: newCount,
        // Absent already means "not known", so an unclassified failure drops the earlier reason instead of adding one.
        lastFailureReason: reason === "unknown" ? undefined : reason,
        ...(isBilling
          ? { billingCooldownUntil: until }
          : { cooldownUntil: until }),
      };
    });
  }

  /**
   * How many queued writes left their state off the disk since this store was made — a refused write (the file
   * cannot be read) and a thrown one both count; moving a broken file aside does not, since the write goes on.
   * Read by the Gateway's `status` (T-1582), like the transcript writer's and session store's counters.
   */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private load(): Record<string, ProfileState> {
    if (this.cache && this.nowMs() - this.cache.loadedAt < this.cacheTtlMs) {
      return this.cache.data;
    }
    const read = readJsonFile(this.storePath, profileStateFileFormat);
    // A missing file is the normal first-run state: empty, silent, not cached.
    if (read.kind === "absent") return {};
    if (read.kind === "ok") {
      this.cache = { data: structuredClone(read.value), loadedAt: this.nowMs() };
      return read.value;
    }
    // Broken or unreadable: logged, and the empty state is cached for the TTL, so it warns once per TTL
    // instead of on every lookup. The file stays where it is; a write decides what to do with it.
    this.logger?.warn("profile-store.read_failed", { path: this.storePath, kind: read.kind, error: read.reason });
    this.cache = { data: {}, loadedAt: this.nowMs() };
    return {};
  }

  private save(data: Record<string, ProfileState>): void {
    writeFileAtomic(this.storePath, JSON.stringify(data, null, 2));
    this.cache = { data: structuredClone(data), loadedAt: this.nowMs() };
  }

  private enqueueWrite(updater: (store: Record<string, ProfileState>) => void): void {
    this.queue = this.queue.then(() => {
      const gate = prepareJsonWrite(this.storePath, profileStateFileFormat, this.nowMs());
      if (gate.kind === "refuse") {
        this.recordWriteFailure();
        this.logger?.warn("profile-store.write_refused", { path: this.storePath, error: gate.reason });
        return;
      }
      if (gate.backupPath !== undefined) {
        this.logger?.warn("profile-store.quarantined", { path: this.storePath, backupPath: gate.backupPath });
      }
      const store = gate.current ?? {};
      updater(store);
      this.save(store);
    }).catch((err: unknown) => {
      // Swallows the error so the queue keeps running, but records the failure: profile state is lost.
      this.recordWriteFailure();
      this.logger?.warn("profile-store.write_failed", {
        path: this.storePath,
        error: errorMessage(err),
      });
    });
  }
}
