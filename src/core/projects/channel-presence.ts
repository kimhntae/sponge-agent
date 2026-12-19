/**
 * core/projects/channel-presence.ts
 *
 * Project-channel binding presence check — pure function, no IO.
 *
 * Decision logic for CLI Ambient Status WS-1 (channel presence badge). `ProjectStore.lastProject`
 * snapshot (binding key → projectId) is taken as an argument, and it checks whether a binding the caller's
 * predicate recognizes is bound to the current project. Which channel's bindings count is the caller's
 * choice (the channel's descriptor `isBindingKey`); loading the registry is the caller's job (entrypoints).
 */
import type { ProjectRegistry } from "../../contracts/projects/registry.js";

export function resolveChannelPresence(
  lastProject: ProjectRegistry["lastProject"],
  projectId: string,
  isBindingKey: (bindingKey: string) => boolean,
): boolean {
  return Object.entries(lastProject).some(
    ([bindingKey, boundProject]) => boundProject === projectId && isBindingKey(bindingKey),
  );
}
