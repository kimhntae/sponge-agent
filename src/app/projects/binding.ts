/**
 * app/projects/binding.ts
 *
 * Channel (channelKey) → project resolution policy (D7·D18).
 *
 * Priority: existing binding (lastProject) → quick-start default project ('daily') →
 * first registered project. If the registry is empty, the quick-start path immediately
 * creates the 'daily' project — there is no no-project mode. A registry that cannot be read is not an empty one:
 * nothing is created or bound over it, and the result says so (`unreadable`) for the channel to word (T-1682).
 *
 * This file decides **when** the quick start creates and where the channel is bound. The creation itself is the
 * project command service's (`createQuickStartProject`), handed in as `createQuickStart`, so the quick-started
 * project gets the same tone, follow-up and log as any other new project (T-1565). The store type below leaves
 * out creation: there is no second way to make a project from here.
 *
 * `resolveOriginConversation` is the read-only side for out-of-band texts (cron results, alerts): which
 * conversation of a stored origin they go to. It never binds — a delivery is not the user choosing a project.
 * Both sides pick the project of an unbound room with the same `defaultProjectOf`, so a cron result lands in the
 * project a message typed in that room would (T-1822, D14).
 */
import { normalizeProjectId } from "../../core/routing/session-key.js";
import type { ProjectStore } from "../../platform/projects/store.js";
import { QUICK_START_PROJECT_ID } from "../../platform/projects/templates.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

export type ResolveProjectResult =
  | { ok: true; projectId: string }
  | { ok: false; reason: string; unreadable?: true };

/** The failure reason while the registry cannot be read: fixed English for logs; channels show their own words. */
export const PROJECT_REGISTRY_UNREADABLE_REASON = "project registry unreadable";

/** What a quick-start creation came to. `exists`: the name was already registered when the creation ran. */
export type QuickStartCreation = { ok: true } | { ok: false; exists: boolean; reason: string };

/** Creates the quick-start project for the channel that came in. It does not bind the channel. */
export type QuickStartCreator = (channelKey: string) => QuickStartCreation;

/** The part of the project store the channel policy uses. */
export type ChannelProjectStore = Pick<ProjectStore, "resolveBinding" | "listProjectNames" | "setBinding">;

export function resolveChannelProject(params: {
  store: ChannelProjectStore;
  channelKey: string;
  createQuickStart: QuickStartCreator;
  logger?: StructuredLogger;
}): ResolveProjectResult {
  const { store, channelKey, createQuickStart, logger } = params;

  const bound = store.resolveBinding(channelKey);
  if (bound) return { ok: true, projectId: bound };

  // An unreadable registry is not "no projects": creating the quick-start project over it would only be refused by
  // the store and fail the run with that write refusal (T-1682, user decision 2026-11-27).
  const listed = store.listProjectNames();
  if (!listed.ok) return { ok: false, reason: PROJECT_REGISTRY_UNREADABLE_REASON, unreadable: true };
  const names = listed.value;
  if (names.length === 0) {
    // D18 lightweight path — immediately creates the 'daily' project.
    const created = createQuickStart(channelKey);
    if (created.ok) {
      logger?.info("projects.quickstart.created", { projectId: QUICK_START_PROJECT_ID, channelKey });
    } else if (created.exists) {
      // Concurrent entry race (INFO-04) — if two messages overlap on an empty registry, the later
      // create always fails with an "exists" refusal. That is not an error, only a sign that another
      // request created it first, so treat it as success and bind to that name to avoid failing the run.
      logger?.info("projects.quickstart.race_detected", { projectId: QUICK_START_PROJECT_ID, channelKey });
    } else {
      return { ok: false, reason: created.reason };
    }
    store.setBinding(channelKey, QUICK_START_PROJECT_ID);
    return { ok: true, projectId: QUICK_START_PROJECT_ID };
  }

  const chosen = defaultProjectOf(names);
  store.setBinding(channelKey, chosen);
  logger?.info("projects.binding.defaulted", { projectId: chosen, channelKey });
  return { ok: true, projectId: chosen };
}

/**
 * The project a room with no binding goes to: the quick-start project if registered, else the first registered one.
 * An empty registry gets the quick-start project (the one a first message creates). Pure: it neither creates nor binds.
 */
export function defaultProjectOf(names: readonly string[]): string {
  if (names.length === 0 || names.includes(QUICK_START_PROJECT_ID)) return QUICK_START_PROJECT_ID;
  return names[0]!;
}

/**
 * The conversation an out-of-band text for a stored origin goes to (T-1537): a room of a channel, the owner's 1:1
 * chat, or none (the caller keeps it in the inbox).
 */
/** `projectId` is undefined when the room is unbound and the registry cannot be read: no project can be decided. */
export type OriginRoomConversation = { readonly kind: "room"; readonly projectId: string | undefined };
/** The part of the project store the out-of-band side reads. It has no write: a delivery never binds or creates. */
export type OriginProjectStore = Pick<ProjectStore, "resolveBinding" | "listProjectNames">;
export type RoomlessOriginConversation = { readonly kind: "owner-direct" } | { readonly kind: "none" };

/**
 * Which conversation an out-of-band text of a stored origin goes to — the one policy, whatever the channel.
 *
 * With a room (the channel restored one from the key and hands its binding keys, most specific first: a topic's
 * own key, then the room's), the room's project is the first key that is bound, else the project a message typed
 * in an unbound room would go to (`defaultProjectOf`, read only — nothing is created or bound). An unreadable
 * registry decides nothing (`projectId` undefined) rather than pretending to be empty, so the result is not sent
 * as if it belonged here (T-1822). This is the project the receiving window shows; it decides whether a result is
 * sent or held.
 * Without a room there is nowhere in the channel to send it: a kind that may wait (`holdable`) is not sent to a
 * guessed receiver, and one that must reach a person now (a security alert) goes to the owner's 1:1 chat.
 * The store is read only with a room.
 */
export function resolveOriginConversation(
  store: OriginProjectStore,
  room: { readonly bindingKeys: readonly string[] },
  holdable: boolean,
): OriginRoomConversation;
export function resolveOriginConversation(
  store: OriginProjectStore,
  room: undefined,
  holdable: boolean,
): RoomlessOriginConversation;
export function resolveOriginConversation(
  store: OriginProjectStore,
  room: { readonly bindingKeys: readonly string[] } | undefined,
  holdable: boolean,
): OriginRoomConversation | RoomlessOriginConversation {
  if (room === undefined) return holdable ? { kind: "none" } : { kind: "owner-direct" };
  let bound: string | undefined;
  for (const key of room.bindingKeys) {
    bound = store.resolveBinding(key);
    if (bound !== undefined) break;
  }
  if (bound !== undefined) return { kind: "room", projectId: normalizeProjectId(bound) };
  const listed = store.listProjectNames();
  return { kind: "room", projectId: listed.ok ? normalizeProjectId(defaultProjectOf(listed.value)) : undefined };
}
