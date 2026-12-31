/**
 * adapters/tools/sessions/received-file-tool.ts
 *
 * `received_file` — opens again a file the user sent (T-2409). The file lies in the sealed state folder, where no file tool
 * or command reaches; this hands out its content, read exactly as `read_file` reads one (`../fs/file-content.ts`), or
 * copies it where the agent may work on it. Without an id it lists the conversation's files.
 *
 * Which file may open is `sent-record.ts`, shared with `picture_view`, and the record's `files`
 * (`core/sessions/received-file-list.ts`). An id that is not in the conversation gets one answer whatever the reason; one
 * that is in the record but not on disk was removed by the retention job, and the answer says so.
 *
 * **Copying** is a write like any other: the destination is declared before the call runs, as content nobody has scanned
 * (`movedFile`), so it meets the session's write rules and cannot land on a managed file. Nothing is ever written over.
 * A call that copies nothing touches no path the model named, and says that to the declaration (`NAMES_NO_PATH`).
 *
 * What comes back is someone else's words (`ingestsExternal`), the file's name included. Neither a name nor a path of the
 * sealed folder goes to the log.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { errorCode } from "../../../contracts/errors.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { PathAccess } from "../../../contracts/security/path-access.js";
import {
  RECEIVED_FILE_TOOL_NAME,
  ReceivedFileInputSchema,
  parseReceivedFileInput,
} from "../../../contracts/sessions/received-file-view.js";
import type { ReceivedFileStore } from "../../../contracts/sessions/received-file.js";
import type { PdfReader } from "../../../contracts/tools/pdf.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { fileMessages, type FileMessage } from "../../../core/sessions/received-file-list.js";
import { fileSizeText } from "../../../core/sessions/received-file-note.js";
import { RECEIVED_FILE_MAX_AGE_DAYS } from "../../../core/system-jobs/retention.js";
import { fillTemplate } from "../../../core/text/template.js";
import { utcOffset } from "../../../core/time/local-clock.js";
import { isNotFound } from "../../../platform/fs/errors.js";
import { linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import { writeNewFile } from "../../../platform/fs/write-new-file.js";
import { createPdfReader } from "../../../platform/pdf/pdf-reader.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import { fileContent } from "../fs/file-content.js";
import { judgedPath, lexicalPath, toAbsolute } from "../fs/shared.js";
import { openSentRecord, readingSent, saidWith, whenSent, type SentRecordDeps, type SentRecordVoice } from "./sent-record.js";

export { RECEIVED_FILE_TOOL_NAME };

const days = RECEIVED_FILE_MAX_AGE_DAYS;
const copy = MODEL_COPY.results.receivedFile;
const VOICE: SentRecordVoice = { ...copy, event: "received_file.read_failed", logs: "code" };

export const RECEIVED_FILE_TOOL = { ...defineTool(
  RECEIVED_FILE_TOOL_NAME,
  fillTemplate(MODEL_COPY.tools.received_file, { days }),
  ReceivedFileInputSchema,
  {
    mutates: true,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: true,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: true,
    declaresPaths: true,
    probeRunsReal: false,
    sendsFiles: false,
    onlyOnChannel: null,
  },
), attachesLineMarks: true as const };

/** What a declarer answers for a well-formed call that names no path — never for one it could not read. */
export const NAMES_NO_PATH = "names-no-path";

/** Declares where the file is copied to, as a write; a call that only lists or reads names no path. */
export const declareReceivedFilePaths =
  (workingDir: string) =>
  (input: unknown): readonly PathAccess[] | typeof NAMES_NO_PATH => {
    const parsed = parseReceivedFileInput(input);
    if (!parsed.ok) return [];
    const { copy_to: to } = parsed.value;
    if (to === undefined) return NAMES_NO_PATH;
    return [{ path: toAbsolute(workingDir, to), mode: "write", movedFile: true, asWritten: lexicalPath(workingDir, to) }];
  };

export type ReceivedFileToolDeps = SentRecordDeps & {
  readonly files: Pick<ReceivedFileStore, "find" | "read">;
  /** Base for a relative `copy_to`. Must match the value the path declarations use. */
  readonly workingDir: string;
  /** IANA zone the times are written in: the Gateway's own, passed in by the assembly code. */
  readonly timeZone: string;
  /** Without one, a reader whose time limits count wall time. */
  readonly readPdf?: PdfReader;
  readonly now?: () => number;
};

export function createReceivedFileTool(deps: ReceivedFileToolDeps): Tool {
  const { files, logger } = deps;
  const readPdf = deps.readPdf ?? createPdfReader();
  const find = (storeKey: StoreSessionKey, id: string) => readingSent("file", () => files.find(storeKey, id), VOICE, logger);

  /** The list the model reads: each file's name and size come from the disk, since the record holds neither. */
  async function describeList(messages: readonly FileMessage[], storeKey: StoreSessionKey, complete: boolean): Promise<string> {
    if (messages.length === 0) return copy.none;
    const lines = await Promise.all(
      messages.map(async (message) => {
        const items = await Promise.all(
          message.files.map(async ({ id }) => {
            const file = await find(storeKey, id);
            if (file === undefined) return fillTemplate(copy.listGone, { id });
            return fillTemplate(copy.listFile, { id, name: JSON.stringify(file.name), size: fileSizeText(file.size) });
          }),
        );
        return fillTemplate(copy.listItem, { when: whenSent(message, deps.timeZone), said: saidWith(message), files: items.join("; ") });
      }),
    );
    const header = fillTemplate(copy.listHeader, { offset: utcOffset((deps.now ?? Date.now)(), deps.timeZone), days });
    return [header, ...(complete ? [] : [copy.listPartial]), ...lines].join("\n");
  }

  return implementTool(RECEIVED_FILE_TOOL, {
    async execute({ id, copy_to: copyTo, ...range }, signal, hooks): Promise<unknown> {
      const plain = (text: string): string => {
        hooks?.onUnmarkedResult?.(text);
        return text;
      };
      const record = await openSentRecord(deps, VOICE);
      if (record.kind === "refused") return plain(record.text);
      const { storeKey, entries, complete } = record;
      if (id === undefined && copyTo !== undefined) throw toolFailure(copy.copyNeedsId);
      const messages = fileMessages(entries);
      if (id === undefined) {
        if (!complete && messages.length === 0) throw toolFailure(copy.readFailed);
        return plain(await describeList(messages, storeKey, complete));
      }

      if (!messages.some((message) => message.files.some((file) => file.id === id))) {
        throw toolFailure(complete ? fillTemplate(copy.notFound, { id }) : copy.readFailed);
      }
      const found = await find(storeKey, id);
      const bytes = found && (await readingSent("file", () => files.read(storeKey, found), VOICE, logger));
      if (bytes === undefined) throw toolFailure(fillTemplate(copy.removed, { id, days }));
      if (copyTo !== undefined) {
        const target = judgedPath(hooks, "write", () => toAbsolute(deps.workingDir, copyTo));
        await copyOut(target, lexicalPath(deps.workingDir, copyTo), bytes);
        logger?.info("tool.received_file.copied", { bytes: bytes.length });
        return plain(fillTemplate(copy.copied, { bytes: bytes.length, path: target }));
      }

      const content = await fileContent(Buffer.from(bytes), range, { tool: RECEIVED_FILE_TOOL_NAME, readPdf, signal, logger });
      if (content.kind === "shown") {
        hooks?.onUnmarkedResult?.(content.unmarked);
        return content.result;
      }
      const kind = content.binary === undefined ? copy.unknownKind : MODEL_COPY.results.readFile.kinds[content.binary];
      return plain(fillTemplate(copy.notShown, { kind, bytes: bytes.length }));
    },
  });
}

/**
 * Writes the copy. `target` is the path the policy judged, as for the other file tools, and a link put on its way since
 * fails the write. It is the named path with its links followed, so a link to nothing yet would let a file appear at its
 * far end: `named` is looked at first, since a link there is already something. Anything else there is found by the write
 * itself, at `target` — asking about it by the name could answer for another folder.
 */
async function copyOut(target: string, named: string, bytes: Uint8Array): Promise<void> {
  let written: boolean;
  try {
    if (await isLink(named)) throw toolFailure(copy.copyExists);
    const links = await linkFreeAccess();
    await links.makeFolders(path.dirname(target));
    written = await links.atPath(target, (opened) => writeNewFile(opened, bytes));
  } catch (error) {
    if (errorCode(error) === undefined) throw error;
    throw toolFailure(fillTemplate(copy.copyFailed, { code: errorCode(error) ?? "" }));
  }
  if (!written) throw toolFailure(copy.copyExists);
}

async function isLink(named: string): Promise<boolean> {
  try {
    return (await fs.lstat(named)).isSymbolicLink();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
