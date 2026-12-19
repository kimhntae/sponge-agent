import type { AgentServiceLike } from "../../src/contracts/runtime.js";

export function makeAgentService(overrides: Partial<AgentServiceLike> = {}): AgentServiceLike {
  return {
    runAgent: () => { throw new Error("not used"); },
    startAgentRequest: () => { throw new Error("not used"); },
    waitForRun: async () => ({ runId: "x", status: "not_found" as const }),
    abortRun: () => ({ runId: "x", status: "not_found" as const, aborted: false }),
    getSession: () => null,
    getChatHistory: () => ({ status: "not_found" as const, sessionKey: "x", messages: [], newerLines: 0 }),
    ...overrides,
  } as unknown as AgentServiceLike;
}
