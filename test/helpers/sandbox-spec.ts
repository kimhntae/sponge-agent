import type { SandboxSpec } from "../../src/contracts/security/sandbox.js";

/**
 * A complete `SandboxSpec` for tests that need a session boundary but are not about it.
 *
 * `PathBoundaryPolicy` denies a file-tool call when no boundary is assembled (fail-closed, T-030), so a test that
 * drives the policy engine with file-tool paths must hand it one. Pass only what the test is about; the typed
 * return value makes the compiler report any axis added to `SandboxSpec` later.
 */
export function makeSandboxSpec(overrides: Partial<SandboxSpec> = {}): SandboxSpec {
  return {
    writePaths: ["/work/project"],
    denyWritePaths: [],
    denyReadPaths: [],
    allowReadPaths: [],
    denyOutboundPorts: [],
    denyOutboundNetwork: false,
    denyUnlinkPaths: [], denyUnlinkRoots: [],
    broadWrite: null,
    narrowRead: null,
    ...overrides,
  };
}
