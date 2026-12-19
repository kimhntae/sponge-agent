/**
 * search-providers/chain.ts
 *
 * Chain decision — pure functions, no IO. the web search tool uses only the result of these
 * functions, so policy is separated from orchestration and unit tests alone cover it.
 *
 * The order of the `backends` list is the auto-mode order (index.ts lists the LLM provider's
 * server-side search first, then dedicated APIs), so there is one list to keep up to date.
 */
import type { SearchAvailabilityContext, SearchBackend, SearchBackendId, WebSearchConfig } from "./types.js";

export type SelectorResolution = {
  selector: SearchBackendId | "auto";
  /** The configured value when it names no backend — the caller warns. */
  unknownProvider?: string;
};

export function resolveSelector(cfg: WebSearchConfig, backends: readonly SearchBackend[]): SelectorResolution {
  const raw = cfg.provider?.trim().toLowerCase();
  if (!raw || raw === "auto") return { selector: "auto" };
  const backend = backends.find((candidate) => candidate.id === raw);
  if (backend) return { selector: backend.id };
  return { selector: "auto", unknownProvider: raw };
}

/**
 * Explicit mode returns only the one selected backend, regardless of availability — the user chose it, so
 * it is never silently swapped for another backend. The caller raises the error immediately.
 * Auto mode returns the backends that pass `isAvailable`, in list order.
 */
export function resolveChain(
  cfg: WebSearchConfig,
  ctx: SearchAvailabilityContext,
  backends: readonly SearchBackend[],
): SearchBackendId[] {
  const { selector } = resolveSelector(cfg, backends);
  if (selector !== "auto") return [selector];
  return backends.filter((backend) => backend.isAvailable(cfg, ctx)).map((backend) => backend.id);
}
