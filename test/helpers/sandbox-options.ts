import path from "node:path";
import type { createSessionAwareExecutor } from "../../src/app/bootstrap/session-executor.js";
import type { ManifestParseResult } from "../../src/contracts/projects/manifest.js";

type SandboxOptions = Parameters<typeof createSessionAwareExecutor>[0]["sandbox"];

/**
 * The `sandbox` option of `createSessionAwareExecutor` for tests that need a boundary but are not about it.
 *
 * The option is required (T-142): an assembly that forgets it fails to compile instead of running without a
 * boundary. The kernel is "available" so the bash tool is exposed (the shell is a fake in
 * these tests, so there is no real isolation). `base` is the project directory and the home directory.
 */
/** A readable manifest with no grants — the fixture for "a project exists and grants nothing". */
export function readableManifest(): ManifestParseResult {
  return {
    ok: true,
    value: {
      name: "fixture",
      createdAt: "2026-11-04T00:00:00.000Z",
      templateVersion: 3,
      agent: {},
    },
  };
}

export function makeSandboxOptions(base: string, overrides: Partial<SandboxOptions> = {}): SandboxOptions {
  return {
    availability: { kind: "available", backend: "macos-seatbelt" },
    config: { denyRead: [] },
    projects: {
      projectDir: () => base,
      loadManifest: () => readableManifest(),
    },
    homeDir: base,
    spongeDataDir: path.join(base, ".sponge"),
    gatewayPort: 39217,
    mcpPort: 39218,
    guideDir: null,
    bundledSkillsDir: null,
    developerCacheFile: null,
    tempCodeCacheNames: [],
    ...overrides,
  };
}
