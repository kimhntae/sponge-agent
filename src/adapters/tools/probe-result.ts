/**
 * adapters/tools/probe-result.ts
 *
 * The marker a pre-check (probe) run returns instead of executing a tool. It lives on its own so the tools that
 * return it from `executeProbe` (bash, the browser, the composite registry) do not import `probe-registry.ts`,
 * which reads the tool catalog that lists those same tools — importing it from there would be a cycle (T-1571).
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";

/**
 * Result returned instead of executing. States the reason so the model does not fall into a retry loop,
 * and asks it to keep going: a check only sees a refused write (the persistent-path warning) if the model
 * still calls the remaining steps, writes included, instead of stopping at the first empty result.
 */
export const PROBE_RESULT: string = MODEL_COPY.results.probeResult;
