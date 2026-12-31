/**
 * adapters/tools/catalog.ts
 *
 * The one list of every tool sponge defines, with its security facts (T-1516). The security tables
 * (`app/security/tool-capability-tables.ts`) and the path-exempt list (`path-declarations.ts`) are derived
 * from it, so a tool's classification lives on its own definition and nowhere else — before this, those
 * were hand-written name lists, and a tool missing from one was silently allowed (T-1505).
 *
 * Every tool is here, whether or not a given session assembles it: channel-bound tools (the Telegram message
 * tools, `onlyOnChannel`) too, so the tables see them in the same place as the rest. A test keeps this list
 * equal to what the canonical assembly registers and keeps each assembled definition's facts equal to the
 * entry here.
 *
 * Holds names and facts only (`ToolFacts`): `web_search`'s definition depends on the configured backend, so
 * its entry is the facts its definition is built with. How each tool is wired for a session is the registration
 * table beside it (`registrations.ts`).
 */
import type { ToolFacts } from "../../contracts/tools/registry.js";
import { BASH_TOOL_DEFINITION } from "./bash/persistent-registry.js";
import { BROWSER_TOOLS } from "./browser/browser-tools.js";
import { CRON_CREATE_TOOL } from "./cron/create-tool.js";
import { CRON_DELETE_TOOL } from "./cron/delete-tool.js";
import { CRON_LIST_TOOL } from "./cron/list-tool.js";
import { CRON_UPDATE_TOOL } from "./cron/update-tool.js";
import { DELETE_FILE_TOOL } from "./fs/delete-file-tool.js";
import { EDIT_FILE_TOOL } from "./fs/edit-file-tool.js";
import { GLOB_TOOL } from "./fs/glob-tool.js";
import { GREP_TOOL } from "./fs/grep-tool.js";
import { MOVE_FILE_TOOL } from "./fs/move-file-tool.js";
import { READ_FILE_TOOL } from "./fs/read-file-tool.js";
import { WRITE_FILE_TOOL } from "./fs/write-file-tool.js";
import { PROJECT_DISTILL_TOOL } from "./projects/distill-tool.js";
import { PROJECT_ADMIN_TOOLS } from "./projects/project-admin-tools.js";
import { SYSTEM_JOBS_HISTORY_TOOL } from "./projects/system-jobs-history-tool.js";
import { USER_PROFILE_UPDATE_TOOL } from "./projects/user-profile-tool.js";
import { PICTURE_VIEW_TOOL } from "./sessions/picture-view-tool.js";
import { RECEIVED_FILE_TOOL } from "./sessions/received-file-tool.js";
import { TOOL_OUTPUT_TOOL } from "./sessions/tool-output-tool.js";
import { SKILL_STATUS_TOOL } from "./skills/skill-status-tool.js";
import { SKILL_VIEW_TOOL } from "./skills/skill-view-tool.js";
import { SKILL_CREATE_TOOL, SKILL_UPDATE_TOOL } from "./skills/skill-write-tools.js";
import { TELEGRAM_MESSAGE_TOOLS } from "./telegram/message-tools.js";
import { SEND_FILE_TOOL } from "./delivery/send-file-tool.js";
import { WEB_FETCH_TOOL } from "./web/fetch-tool.js";
import { WEB_SEARCH_TOOL_FACTS } from "./web/search-tool.js";

/**
 * Throws when two entries share a name — a catalog that answers one name two ways cannot be derived from.
 * Exported so the check itself is testable.
 */
export function checkedCatalog(entries: readonly ToolFacts[]): readonly ToolFacts[] {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.name)) throw new Error(`tool catalog: "${entry.name}" is listed twice`);
    seen.add(entry.name);
  }
  return entries;
}

export const TOOL_CATALOG: readonly ToolFacts[] = checkedCatalog([
  BASH_TOOL_DEFINITION,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL_FACTS,
  GLOB_TOOL,
  GREP_TOOL,
  READ_FILE_TOOL,
  WRITE_FILE_TOOL,
  EDIT_FILE_TOOL,
  DELETE_FILE_TOOL,
  MOVE_FILE_TOOL,
  SKILL_VIEW_TOOL,
  SKILL_STATUS_TOOL,
  SKILL_CREATE_TOOL,
  SKILL_UPDATE_TOOL,
  CRON_CREATE_TOOL,
  CRON_UPDATE_TOOL,
  CRON_DELETE_TOOL,
  CRON_LIST_TOOL,
  PROJECT_DISTILL_TOOL,
  SYSTEM_JOBS_HISTORY_TOOL,
  TOOL_OUTPUT_TOOL,
  PICTURE_VIEW_TOOL,
  RECEIVED_FILE_TOOL,
  USER_PROFILE_UPDATE_TOOL,
  ...PROJECT_ADMIN_TOOLS,
  ...BROWSER_TOOLS,
  ...TELEGRAM_MESSAGE_TOOLS,
  SEND_FILE_TOOL,
]);
