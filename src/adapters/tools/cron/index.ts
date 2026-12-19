/**
 * adapters/tools/cron/index.ts
 *
 * The four cron scheduling tools (`cron_create`, `cron_update`, `cron_delete`, `cron_list`).
 *
 * Depends only on `CronRegistrar` (contracts), not on `app/cron/scheduler.ts` (app layer).
 * The composition point (`app/bootstrap`) connects them through `createCronRegistrar`.
 *
 * **Registration**: the `group: "cron"` entry in `adapters/tools/registrations.ts` registers these tools
 * whenever the tool environment carries a registrar (`env.cron`). This file makes no such decision;
 * it creates the tools whenever a registrar is injected.
 */
import type { Tool } from "../../../contracts/tools/registry.js";
import { createCronCreateTool } from "./create-tool.js";
import type { CronToolDeps } from "./cron-tool-deps.js";
import { createCronDeleteTool } from "./delete-tool.js";
import { createCronUpdateTool } from "./update-tool.js";
import { createCronListTool } from "./list-tool.js";

export { createCronCreateTool } from "./create-tool.js";
export type { CronToolDeps } from "./cron-tool-deps.js";
export { createCronDeleteTool } from "./delete-tool.js";
export { createCronUpdateTool } from "./update-tool.js";
export { createCronListTool } from "./list-tool.js";
export { recheckOneShotTime, toCronRegistrationSchedule } from "./schedule.js";

export function createCronTools(deps: CronToolDeps): Tool[] {
  return [
    createCronCreateTool(deps),
    createCronUpdateTool(deps),
    createCronDeleteTool(deps),
    createCronListTool(deps),
  ];
}
