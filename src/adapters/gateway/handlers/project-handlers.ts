/**
 * adapters/gateway/handlers/project-handlers.ts
 *
 * project.* RPC — lists, shows the current, switches, creates, and deletes projects (D7·D18).
 * What each one means (creation runs what follows a creation; deletion moves the project to the
 * archive and refuses the project the requesting channel is in or any connected CLI window has open) is
 * in the owner command service,
 * which Telegram's `/project` calls too. These handlers validate parameters and add the session key
 * the CLI switches to.
 * The single source of truth for bindings (channelKey → project) is the registry (lastProject).
 * A request without a channelKey uses the default CLI binding; a `sponge chat` window sends its own key
 * (`cli:w-…`, T-422), which the owner command service answers for that window's project.
 * A connection may change CLI bindings only.
 */
import type { OwnerCommandAdmin } from "../../../contracts/commands/owner-commands.js";
import { storeSessionKey, CLI_MAIN_SESSION_REST } from "../../../core/routing/session-key.js";
import {
  CLI_DEFAULT_CHANNEL_KEY,
  parseProjectDeleteParams,
  parseProjectNameParams,
  parseProjectNewParams,
  readChannelKeyParam,
} from "../../../contracts/gateway/admin-params.js";
import type { MethodHandler } from "../handler-types.js";
import { answer, connectionCaller } from "./owner-command-result.js";
import { invalidRequest } from "./gateway-error.js";

function channelKeyOf(params: unknown): string {
  return readChannelKeyParam(params) ?? CLI_DEFAULT_CHANNEL_KEY;
}

/** Main sessionKey of a CLI window in the project. */
function cliSessionKey(projectId: string): string {
  return storeSessionKey({ projectId, rest: CLI_MAIN_SESSION_REST });
}

export function buildProjectHandlers(options: { ownerCommands: OwnerCommandAdmin }): Record<string, MethodHandler> {
  const { ownerCommands } = options;

  return {
    "project.list": async (params: unknown, context) => {
      const { projects, current, summaries, text, archiveDir } = answer(ownerCommands.listProjects(connectionCaller(context), channelKeyOf(params)));
      // `entries`: the table rows (`parseProjectListEntries`), so the CLI can redraw them at the terminal width.
      // `archiveDir`: where a deletion moves files (`parseProjectListArchiveDir`), named by the CLI's delete question.
      return { projects, current: current ?? null, entries: summaries, text, ...(archiveDir !== undefined ? { archiveDir } : {}) };
    },

    "project.current": async (params: unknown, context) => {
      const { current, text } = answer(ownerCommands.listProjects(connectionCaller(context), channelKeyOf(params)));
      if (!current) return { current: null, sessionKey: null, text };
      return { current, sessionKey: cliSessionKey(current), text };
    },

    "project.use": async (params: unknown, context) => {
      const parsed = parseProjectNameParams("project.use", params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const { current, text } = answer(ownerCommands.useProject(connectionCaller(context), channelKeyOf(params), parsed.value.name));
      return { ok: true, current, sessionKey: cliSessionKey(current), text };
    },

    "project.new": async (params: unknown, context) => {
      const parsed = parseProjectNewParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const { current, text, kickoff } = answer(ownerCommands.createProject(connectionCaller(context), channelKeyOf(params), parsed.value));
      // `kickoff`: the first-run message the CLI sends into the new session so the agent drafts the settings.
      return { ok: true, current, sessionKey: cliSessionKey(current), text, ...(kickoff !== undefined ? { kickoff } : {}) };
    },

    "project.delete": async (params: unknown, context) => {
      const parsed = parseProjectDeleteParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const result = await ownerCommands.deleteProject(connectionCaller(context), channelKeyOf(params), parsed.value.name, {
        confirmed: parsed.value.confirmed,
      });
      return { ok: true, ...answer(result) };
    },
  };
}
