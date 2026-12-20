/**
 * adapters/gateway/handlers/run-admission.ts — The check the run entry RPCs (`chat.send`, `agent`, `skill.new`) make
 * before a run is created.
 *
 * A session key of a deleted project is refused with an answer, so the user learns the project is gone
 * instead of watching a run whose records go nowhere. Keeping the deleted project's state folder from coming
 * back is not this check's job: the session store and the transcript writer refuse every write for a project
 * that is not live (`app/projects/project-liveness.ts`), whatever RPC reached them. Both read the same
 * predicate, injected here as `isProjectRegistered`.
 *
 * Only the run entries answer this way (`chat.send`, `agent`, `skill.new`): they are where the client picks the session key and expects a reply.
 * Telegram resolves its project per message from the registry binding, and deleting a project drops its
 * bindings and scheduled jobs, so those paths never carry a deleted project's key.
 *
 * Passes without a check when no admission is injected (tests, assemblies without a
 * project store) and when the key is not a `project:` key (its handling belongs to key normalization).
 */
import type { ProjectDeletedBlockedPayload } from "../../../contracts/gateway/payloads.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { normalizeStoreSessionKey, projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import { parseProjectSessionKey } from "../../../core/routing/session-key-utils.js";
import { handlerText } from "./handler-text.js";

/** Injected as one group: the language is required whenever the check is on. */
export type RunAdmission = {
  /** Whether the project is in the registry now. Read on every request so a delete takes effect at once. */
  isProjectRegistered: (projectId: string) => boolean;
  locale: Locale;
};

export function deletedProjectRefusal(
  sessionKey: string | undefined,
  admission: RunAdmission | undefined,
  logger: StructuredLogger,
): ProjectDeletedBlockedPayload | undefined {
  if (!admission || sessionKey === undefined) return undefined;
  const { isProjectRegistered } = admission;
  // Read the key the way the agent service will store it, so a casing or spacing variant is not a way around.
  if (!parseProjectSessionKey(sessionKey.trim().toLowerCase())) return undefined;
  const projectId = projectIdOfSessionKey(normalizeStoreSessionKey(sessionKey));
  if (isProjectRegistered(projectId)) return undefined;
  logger.warn("gateway.run.project_deleted", { sessionKey, projectId });
  return {
    ok: false,
    reason: "project-deleted",
    projectId,
    text: handlerText(admission.locale).session.projectDeleted(projectId),
  };
}
