/**
 * adapters/tools/delivery/send-file-tool.ts
 *
 * `send_file` (T-1863): the model sends a file of the project folder, or the latest picture the project browser
 * showed it, into the owner's conversation — instead of only telling the owner a path they cannot open away from the
 * Mac.
 *
 * **What may be sent.** Only a regular file whose real path (symlinks resolved) is inside the project folder's real
 * path, or the newest picture of the project's browser step log. The path boundary (`PathBoundaryPolicy`) is not used:
 * it also opens approved paths outside the home and the shared zone, wider than "the project folder", and the
 * screenshot input has no path to declare. So the tool declares no paths and judges the folder itself. Inside the
 * folder, the personal layer goes only where the session may read it — the same two core rules the read policy uses
 * (`personalLayerPaths`, `personalReadAllowed`), so a scheduled run cannot send `memory.md` (spec PM-15, PM-25).
 *
 * **Where it goes**, decided per call in this order:
 * 1. An unattended run (a scheduled one — the trust table's `unattended` column): the file rides with the run's result (`ScheduledResultFiles`) and goes to the
 *    conversation the result lands in — the delivery decides that conversation once, for text and files alike. A
 *    scheduled run's channel is recorded as the local one, so trust is read before the channel.
 * 2. A Telegram run: straight into the run's chat and topic (`RunFileSender`).
 * 3. Anything else (the terminal): nothing is sent; the result tells the model to give the path. A screenshot has no
 *    path the model may show (the step log is sealed, T-1868), so it is told how to keep one instead.
 *
 * **Who has it.** The trust table's `sendFiles` column (`core/security/trust-capabilities.ts`) — the owner's sessions
 * only. The trust clamp hides the tool where it is false, and the tool refuses by the same column when called past
 * the clamp, as a returned result — one table decides both.
 *
 * Shape and size are decided here, not by the channel: a scheduled run's file leaves only after the run ends, when a
 * refusal could no longer reach the model. Logs carry reason codes and kinds, never a path or a caption.
 */
import fs from "node:fs";
import path from "node:path";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { ChannelType } from "../../../contracts/channels/chat-type.js";
import {
  MAX_FILE_BYTES,
  MAX_PICTURE_BYTES,
  PICTURE_EXTENSIONS,
  type OutgoingFile,
  type OutgoingFileKind,
  type RunFileSender,
  type ScheduledResultFiles,
} from "../../../contracts/channels/file-send.js";
import { SendFileInputSchema, parseSendFileInput, type SendFileInput } from "../../../contracts/tools/send-file-input.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import type { ToolDefinition, ToolSecurity, Tool } from "../../../contracts/tools/registry.js";
import { errorCode, hasErrorCode } from "../../../contracts/errors.js";
import { personalLayerPaths, personalReadAllowed } from "../../../core/projects/personal-layer.js";
import { trustCapabilities } from "../../../core/security/trust-capabilities.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";

const COPY = MODEL_COPY.results.sendFile;
const MB = 1024 * 1024;

const SEND_FILE_SECURITY: ToolSecurity = {
  mutates: false,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: true,
  onlyOnChannel: null,
};

export const SEND_FILE_TOOL: ToolDefinition<SendFileInput> = defineTool(
  "send_file",
  fillTemplate(MODEL_COPY.tools.send_file, {
    maxPictureMb: String(MAX_PICTURE_BYTES / MB),
    maxFileMb: String(MAX_FILE_BYTES / MB),
  }),
  SendFileInputSchema,
  SEND_FILE_SECURITY,
  parseSendFileInput,
);

export type SendFileToolOptions = {
  /** The project folder: the only place a `path` may point into. */
  readonly projectDir: string;
  /** The base a relative `path` is resolved against — the same one every other tool uses. */
  readonly workingDir: string;
  /** This project's browser step log (`browserStepsDir`). */
  readonly stepsDir: string;
  readonly getTrust: () => SessionTrust;
  readonly getRunId: () => string | undefined;
  readonly getChannelType: () => ChannelType;
  /** The live senders by channel; a channel absent here cannot send files. */
  readonly live: Partial<Record<ChannelType, RunFileSender>>;
  /** Read at call time: the scheduled-result delivery is built after the session executor. */
  readonly scheduled: () => ScheduledResultFiles | undefined;
  readonly logger?: StructuredLogger;
};

/** A file the tool chose, with what the result sentence calls it. */
type Chosen = { readonly file: OutgoingFile; readonly what: string };

class SendFile {
  constructor(private readonly options: SendFileToolOptions) {}

  async execute(input: ToolInput<typeof SEND_FILE_TOOL>): Promise<string> {
    const trust = this.options.getTrust();
    const capabilities = trustCapabilities(trust.trust);
    if (!capabilities.sendFiles) {
      this.refused("third-party");
      return COPY.thirdParty;
    }
    // Nobody watches an unattended run, so its files go with its result instead of into a live turn.
    const scheduled = capabilities.unattended;
    const channel = this.options.getChannelType();
    // The terminal shows no files; a scheduled run's channel reads as the terminal, so it is excluded first.
    const pathOnly = !scheduled && this.options.live[channel] === undefined;
    if (pathOnly && input.source.kind === "last-screenshot") return COPY.cliScreenshot;

    const chosen = this.choose(input, trust);
    if (pathOnly) return fillTemplate(COPY.cliPath, { path: chosen.file.path });
    const runId = this.options.getRunId();
    if (runId === undefined) throw this.notSent("no-run", "no run is active");

    if (scheduled) {
      const results = this.options.scheduled();
      if (results === undefined) throw this.notSent("no-delivery", "scheduled results cannot carry files right now");
      results.attach(runId, chosen.file);
      this.options.logger?.info("send_file.attached", { runId, kind: chosen.file.kind });
      return fillTemplate(COPY.attached, { what: chosen.what, kind: kindWord(chosen.file.kind) });
    }

    const sender = this.options.live[channel];
    if (sender === undefined) throw this.notSent("no-sender", "this conversation cannot receive files");
    const sent = await sender.sendFileForRun(runId, chosen.file);
    if (!sent.ok) throw this.notSent("send-failed", sent.reason);
    this.options.logger?.info("send_file.sent", { runId, channel, kind: chosen.file.kind });
    return fillTemplate(COPY.sent, { what: chosen.what, kind: kindWord(chosen.file.kind) });
  }

  private choose(input: SendFileInput, trust: SessionTrust): Chosen {
    if (input.source.kind === "last-screenshot") {
      const shot = latestStepPicture(this.options.stepsDir);
      if (shot === undefined) {
        this.refused("no-screenshot");
        throw toolFailure(COPY.noScreenshot);
      }
      // Kept as its real path, like a project file's, so a held result can check it again the same way (T-1914).
      const file = withCaption({ path: realPathOf(shot.path), name: `screenshot-${shot.taken.replace(/[: ]/g, "-")}.jpg`, kind: "photo" }, input);
      return { file, what: fillTemplate(COPY.screenshotWhat, { taken: shot.taken }) };
    }
    const asked = input.source.path;
    const resolved = path.resolve(this.options.workingDir, asked);
    let real: string;
    let projectReal: string;
    try {
      real = fs.realpathSync.native(resolved);
      projectReal = fs.realpathSync.native(this.options.projectDir);
    } catch (error) {
      // The error text names the path; the log keeps only its code.
      this.refused("not-a-file", errorCode(error));
      throw toolFailure(fillTemplate(COPY.notAFile, { path: asked }));
    }
    if (!isInside(projectReal, real)) {
      this.refused("outside-project");
      throw toolFailure(fillTemplate(COPY.outsideProject, { path: asked }));
    }
    if (!personalReadAllowed(trust) && isPersonalLayer(projectReal, real)) {
      this.refused("personal-layer");
      throw toolFailure(COPY.personalLayer);
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      this.refused("not-a-file");
      throw toolFailure(fillTemplate(COPY.notAFile, { path: asked }));
    }
    if (stat.size > MAX_FILE_BYTES) {
      this.refused("too-large");
      throw toolFailure(fillTemplate(COPY.tooLarge, { sizeMb: (stat.size / MB).toFixed(1), maxMb: String(MAX_FILE_BYTES / MB) }));
    }
    const name = path.basename(real);
    const file = withCaption({ path: real, name, kind: outgoingKind(name, stat.size) }, input);
    return { file, what: name };
  }

  private notSent(code: string, reason: string): Error {
    this.refused(code);
    return toolFailure(fillTemplate(COPY.notSent, { reason }));
  }

  private refused(reason: string, detail?: string): void {
    this.options.logger?.info("send_file.refused", { reason, ...(detail !== undefined ? { detail } : {}) });
  }
}

export function createSendFileTool(options: SendFileToolOptions): Tool {
  const tool = new SendFile(options);
  return implementTool(SEND_FILE_TOOL, { execute: (input) => tool.execute(input) });
}

/** A picture by its name, small enough for a picture; everything else is a document. */
export function outgoingKind(name: string, size: number): OutgoingFileKind {
  const picture = PICTURE_EXTENSIONS.includes(path.extname(name).toLowerCase());
  return picture && size <= MAX_PICTURE_BYTES ? "photo" : "document";
}

function withCaption(file: OutgoingFile, input: SendFileInput): OutgoingFile {
  return input.caption !== undefined ? { ...file, caption: input.caption } : file;
}

function kindWord(kind: OutgoingFileKind): string {
  return kind === "photo" ? "photo" : "document";
}

function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Whether `real` is a personal-layer entry of the project, or inside its folder entry. */
function isPersonalLayer(projectReal: string, real: string): boolean {
  return personalLayerPaths(projectReal).some((entry) => real === entry || real.startsWith(entry + path.sep));
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STEP_RE = /^(\d{2})-(\d{2})-(\d{2})-(\d{3})(?:-(\d+))?\.jpg$/;

/**
 * The newest picture of a step log: `<YYYY-MM-DD>/<HH-MM-SS-mmm>[-n].jpg`, UTC (the browser tools' naming). Within one
 * millisecond a later picture carries a higher `-n`, which sorts before the bare name as text, so the order is by
 * stamp and then by that number. `undefined` when there is none.
 */
export function latestStepPicture(stepsDir: string): { path: string; taken: string } | undefined {
  const days = readNames(stepsDir)
    .filter((name) => DAY_RE.test(name))
    .sort()
    .reverse();
  for (const day of days) {
    let best: { name: string; stamp: string; n: number } | undefined;
    for (const name of readNames(path.join(stepsDir, day))) {
      const match = STEP_RE.exec(name);
      if (!match) continue;
      const stamp = `${match[1]}:${match[2]}:${match[3]}.${match[4]}`;
      const n = match[5] === undefined ? 1 : Number(match[5]);
      if (best === undefined || stamp > best.stamp || (stamp === best.stamp && n > best.n)) best = { name, stamp, n };
    }
    if (best !== undefined) return { path: path.join(stepsDir, day, best.name), taken: `${day} ${best.stamp.slice(0, 8)}` };
  }
  return undefined;
}

/** The real path of a picture just found in the step log; the found path when it vanished in between. */
function realPathOf(found: string): string {
  try {
    return fs.realpathSync.native(found);
  } catch (error) {
    // Gone since it was listed: the path stays as found and the send reports it missing later.
    if (errorCode(error) !== undefined) return found;
    throw error;
  }
}

/** A folder's entry names; none when it is missing or unreadable (no step log yet). */
function readNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return [];
    throw error;
  }
}
