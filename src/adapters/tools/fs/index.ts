import { createGlobTool } from "./glob-tool.js";
import { createGrepTool } from "./grep-tool.js";
import { createReadFileTool } from "./read-file-tool.js";
import { createWriteFileTool } from "./write-file-tool.js";
import { createEditFileTool } from "./edit-file-tool.js";
import { createDeleteFileTool } from "./delete-file-tool.js";
import { createMoveFileTool } from "./move-file-tool.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import type { DeclaredFileMoves } from "../../../contracts/projects/declared-moves.js";
import type { PdfReader } from "../../../contracts/tools/pdf.js";
import type { WalkToolOptions } from "./shared.js";

export type FsToolsOptions = WalkToolOptions & {
  /** Told of every file `move_file` moved. Unset: a running skeleton check puts back what it took out of `archive/`. */
  readonly declaredMoves?: DeclaredFileMoves;
  /** Opens a PDF for `read_file`. Unset: a reader whose time limits count wall time. */
  readonly readPdf?: PdfReader;
};

/**
 * File tool bundle that takes paths as arguments (3 read + 2 write + 1 delete + 1 move).
 *
 * Path control does not happen here. `PathBoundaryPolicy` (app/security) decides
 * **before** execution. Each tool only declares the paths it will touch (`../path-declarations.ts`). The one part left
 * to a tool is below a search root: `glob` and `grep` leave sealed zones out with the same judgment (`walkFiles`).
 * Write tools also declare the **incoming content**, in addition to the path (enforced by the
 * `PathAccess` union), and `InjectionWritePolicy` scans that content.
 * The delete tool declares its target, and `DeleteGuardPolicy` rejects protected targets. The move tool declares
 * its source as a read and a moved delete and its destination as a write, so each side is judged by the same rules.
 *
 * All seven always register. Which of them a session may see is not decided here: the session executor
 * hides what the trust clamp denies (`FilteredToolRegistry`), so a third-party session still never lists
 * the write tools.
 */
export function createFsTools(options: FsToolsOptions): Tool[] {
  return [
    createGlobTool(options),
    createGrepTool(options),
    createReadFileTool(options.workingDir, options.logger, options.readPdf),
    createWriteFileTool(options.workingDir, options.logger),
    createEditFileTool(options.workingDir, options.logger),
    createDeleteFileTool(options.workingDir, options.logger),
    createMoveFileTool(options.workingDir, options.logger, options.declaredMoves),
  ];
}
