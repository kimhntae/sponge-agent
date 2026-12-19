/**
 * The fixed CLI working folders as the assembly hands them over (T-1884): a folder together with the watch that warns
 * once when it is found not empty. The event names are the ones the gateway assembly uses.
 */
import { EmptyFolderWatch } from "../../src/platform/fs/empty-folder-watch.js";

export const ONESHOT_DIR_EVENT = "claudecode.oneshot_dir_not_empty";
export const SEARCH_DIR_EVENT = "web_search.claude_native.work_dir_not_empty";

/** The claudecode one-shot folder, watched under the assembly's event. */
export const oneshotFolder = (dir: string): EmptyFolderWatch => new EmptyFolderWatch(dir, ONESHOT_DIR_EVENT);

/** The claude-native web search folder, watched under the assembly's event. */
export const searchFolder = (dir: string): EmptyFolderWatch => new EmptyFolderWatch(dir, SEARCH_DIR_EVENT);
