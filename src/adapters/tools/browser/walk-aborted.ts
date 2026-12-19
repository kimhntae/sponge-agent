/**
 * adapters/tools/browser/walk-aborted.ts
 *
 * The run was cancelled while `browser_screenshot` was walking a page (T-1979, T-1987). Thrown at the next step and
 * turned into the tool's own sentence; it never leaves the browser tools.
 */
export class WalkAborted extends Error {
  constructor() {
    super("cancelled");
    this.name = "WalkAborted";
  }
}
