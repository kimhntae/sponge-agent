/**
 * platform/config/agent-profiles.ts
 *
 * Agent profile store: the single read/write path for `agents.list[]` in
 * `~/.sponge/config/sponge.config.json`.
 *
 * `config.patch` can also modify the same file, but a separate typed entry point exists so that
 * the CRUD invariants (unique ids, per-item merge, explicit failure when missing) are kept in one place.
 * If several callers each manipulate the array, the rules get duplicated and only one copy gets fixed.
 */
import { loadSpongeConfig } from "./sponge-config.js";
import { updateConfig } from "./config-file.js";
import {
  parseAgentProfile,
  AgentProfile,
  type AgentProfileInput,
} from "../../contracts/agents/profile.js";
import { isRecord } from "../../contracts/parse.js";

/** One `agents.list` value that does not fit the profile schema, located so a person can fix it by hand. */
export type InvalidAgentEntry = {
  /** Where the bad value sits, e.g. `agents.list[1]`, or `agents` / `agents.list` when the container itself is wrong. */
  location: string;
  /** The entry's `id` when it is a string, to help find it in the file. */
  id?: string;
  /** Schema problems as `<path>: <message>`. */
  problems: string[];
};

export type AgentProfileError =
  | { kind: "not_found"; agentId: string }
  | { kind: "duplicate"; agentId: string }
  | { kind: "invalid_entries"; entries: InvalidAgentEntry[] };

export type AgentProfileResult<T> = { ok: true; value: T } | { ok: false; error: AgentProfileError };

/**
 * Reads `agents.list[]` and reports every value that does not fit, instead of only dropping it.
 * A missing `agents` or `agents.list` is an empty list; a present value of the wrong type is invalid,
 * because writing over it would erase what the person wrote.
 */
function inspectList(config: Record<string, unknown>): { profiles: AgentProfile[]; invalid: InvalidAgentEntry[] } {
  const agents = config["agents"];
  if (agents === undefined) return { profiles: [], invalid: [] };
  if (!isRecord(agents)) {
    return { profiles: [], invalid: [{ location: "agents", problems: ["must be an object"] }] };
  }
  const list = agents["list"];
  if (list === undefined) return { profiles: [], invalid: [] };
  if (!Array.isArray(list)) {
    return { profiles: [], invalid: [{ location: "agents.list", problems: ["must be an array"] }] };
  }
  const profiles: AgentProfile[] = [];
  const invalid: InvalidAgentEntry[] = [];
  list.forEach((entry, index) => {
    const parsed = parseAgentProfile(entry);
    if (parsed.ok) {
      profiles.push(parsed.value);
      return;
    }
    const id = isRecord(entry) && typeof entry["id"] === "string" ? entry["id"] : undefined;
    invalid.push({
      location: `agents.list[${index}]`,
      ...(id !== undefined ? { id } : {}),
      problems: parsed.issues.map((issue) => `${issue.path || "/"}: ${issue.message}`),
    });
  });
  return { profiles, invalid };
}

/**
 * Reads are lenient: the config file is external input that people edit by hand, so only entries with
 * the right shape pass. If one broken entry made the whole list unreadable, the user could not find the cause.
 */
function readList(config: Record<string, unknown>): AgentProfile[] {
  return inspectList(config).profiles;
}

/** What one write decides from the current valid list: the list to save and the value to report, or a refusal. */
type ListDecision<T> = { ok: true; list: AgentProfile[]; value: T } | { ok: false; error: AgentProfileError };

/**
 * Reads, checks and replaces `agents.list[]` inside one `updateConfig` slot, so no other writer of the
 * file (another agent RPC, `config.patch`) can land between the read and the write and be overwritten.
 *
 * Writes are strict: the whole array is replaced, so writing from the filtered list would silently
 * delete the skipped entries. Any invalid value refuses the write, names what is wrong, and leaves the
 * file untouched so the person can fix it. Checked before duplicate/not-found. A refusal hands
 * `updateConfig` the object it received, which means "no change" and skips the write.
 * Only `list` is replaced; other keys under `agents` are settings the list does not own.
 */
async function updateList<T>(
  configPath: string,
  decide: (list: AgentProfile[]) => ListDecision<T>,
): Promise<AgentProfileResult<T>> {
  let result: AgentProfileResult<T> | undefined;
  await updateConfig(configPath, (current) => {
    const { profiles, invalid } = inspectList(current);
    if (invalid.length > 0) {
      result = { ok: false, error: { kind: "invalid_entries", entries: invalid } };
      return current;
    }
    const decision = decide(profiles);
    if (!decision.ok) {
      result = decision;
      return current;
    }
    result = { ok: true, value: decision.value };
    const agents = isRecord(current["agents"]) ? current["agents"] : {};
    return { ...current, agents: { ...agents, list: decision.list } };
  });
  // `updateConfig` resolves only after running `mutate`, which sets `result` on every path.
  if (result === undefined) throw new Error("agent profile update finished without a decision");
  return result;
}

export async function listAgentProfiles(
  configPath: string,
): Promise<AgentProfile[]> {
  return readList(await loadSpongeConfig(configPath));
}

export async function createAgentProfile(
  configPath: string,
  agentId: string,
  input: AgentProfileInput,
): Promise<AgentProfileResult<AgentProfile>> {
  return updateList(configPath, (list) => {
    if (list.some((e) => e.id === agentId)) {
      return { ok: false, error: { kind: "duplicate", agentId } };
    }
    const created: AgentProfile = { id: agentId, ...input };
    return { ok: true, list: [...list, created], value: created };
  });
}

export async function updateAgentProfile(
  configPath: string,
  agentId: string,
  patch: AgentProfileInput,
): Promise<AgentProfileResult<AgentProfile>> {
  return updateList(configPath, (list) => {
    const index = list.findIndex((e) => e.id === agentId);
    if (index === -1) return { ok: false, error: { kind: "not_found", agentId } };

    // Merges per item; replacing the whole entry would silently drop fields not sent this time.
    const updated: AgentProfile = { ...list[index]!, ...patch, id: agentId };
    const next = [...list];
    next[index] = updated;
    return { ok: true, list: next, value: updated };
  });
}

/**
 * An unknown id **returns a failure**. Returning `{ok:true}` would make the UI show the agent as
 * deleted while nothing actually changed. A silent success is a silent failure.
 */
export async function deleteAgentProfile(
  configPath: string,
  agentId: string,
): Promise<AgentProfileResult<{ id: string }>> {
  return updateList(configPath, (list) => {
    if (!list.some((e) => e.id === agentId)) {
      return { ok: false, error: { kind: "not_found", agentId } };
    }
    return { ok: true, list: list.filter((e) => e.id !== agentId), value: { id: agentId } };
  });
}
