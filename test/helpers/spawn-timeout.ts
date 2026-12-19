/**
 * The time limit for a test or hook that runs a batch of child processes one after another (git, bash scripts, a tool
 * started as its own process) — T-1930.
 *
 * Such a test does a bounded amount of work, but every child pays the machine's process start-up cost, and that cost
 * is what grows when several worktrees and sessions run at once: on 2026-12-08 the same tests took 2–3 times their
 * idle time at load 40 and 10–20 times during a stretch where starting any process stalled (a single `ps` over 8 s,
 * a plain `node` script over 30 s). Their slowest observed run was 65 s; this is about twice that. A test whose
 * children hang still fails here, only later.
 *
 * Use it only for tests whose time is child processes — a fast gate keeps the default limit, so a real hang there
 * shows up early.
 */
export const SPAWNING_TEST_TIMEOUT_MS = 120_000;
