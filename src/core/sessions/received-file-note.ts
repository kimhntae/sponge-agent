/**
 * core/sessions/received-file-note.ts
 *
 * What the model is told about a file that came with the turn (T-2398): its name, type and size, when it goes, and
 * whether it can be looked at. Added to that turn only (`turn-input.ts`). The name is quoted with its own quotes escaped,
 * so it cannot end early and read on as part of the note.
 *
 * It names the tool that opens the file again and the file's id (T-2409), the tool the way the attempt's model calls it.
 */
import type { ReceivedFile } from "../../contracts/sessions/received-file.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { RECEIVED_FILE_MAX_AGE_DAYS } from "../system-jobs/retention.js";
import { fillTemplate } from "../text/template.js";
import { bareToolName, renderToolNames, type ToolNaming } from "../tools/tool-name-placeholder.js";

export function receivedFileNote(file: ReceivedFile, naming: ToolNaming = bareToolName): string {
  // The tool's name first: a file name may hold the same placeholder.
  return fillTemplate(renderToolNames(templateOf(file), naming), {
    id: file.id,
    name: JSON.stringify(file.name),
    type: file.type,
    size: fileSizeText(file.size),
    days: RECEIVED_FILE_MAX_AGE_DAYS,
  });
}

/** Whether the PDF really reaches the model is known later; the note that takes it back comes after this one (`unseenPdfNote`). */
function templateOf(file: ReceivedFile): string {
  const copy = MODEL_COPY.messages.receivedFile;
  if (file.shownAsPicture) return copy.picture;
  return file.pdf === undefined ? copy.closed : copy.pdf;
}

export function fileSizeText(size: number): string {
  if (size < 1024) return `${size} bytes`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
