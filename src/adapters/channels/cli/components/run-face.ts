/**
 * adapters/channels/cli/components/run-face.ts — Which face the run-state line shows, and what is on its screen
 * (T-2085). Pure: `RunFaceLine.tsx` draws it, `ReplApp.tsx` places it right above the input box.
 *
 * One line, one face at a time. It takes the place of the spinner lines rather than joining them: only the glyphs on
 * the face's screen move, and a face that waits for the user or reports an end stands still.
 */
import { CHARACTER_COLOR } from "../theme.js";
import type { ReplState } from "./repl-reducer.js";

export type RunFace = "locked" | "working" | "thinking" | "error" | "done";

type FaceLook = {
  /** What the screen shows, five cells each. More than one frame means it moves. */
  readonly frames: readonly [string, ...string[]];
  readonly frameMs: number;
  readonly color: string;
};

export const RUN_FACES: Readonly<Record<RunFace, FaceLook>> = {
  locked: { frames: ["  !  "], frameMs: 0, color: CHARACTER_COLOR.A },
  working: { frames: [" >_  ", " >   "], frameMs: 500, color: CHARACTER_COLOR.M },
  thinking: { frames: ["•    ", "• •  ", "• • •"], frameMs: 400, color: CHARACTER_COLOR.M },
  error: { frames: [" x x "], frameMs: 0, color: CHARACTER_COLOR.R },
  done: { frames: ["  ✓  "], frameMs: 0, color: CHARACTER_COLOR.M },
};

/** Cells before the label: the free first column, the face (5 + 2 sides) and the gap. */
export const RUN_FACE_LABEL_OFFSET = 10;

/** Below this width the label would say too little beside the face; the plain activity lines are used instead. */
export const RUN_FACE_MIN_COLUMNS = 40;

/** Rows an approval window or a picker must keep for a face, or the blank row above it, to add a row beside it. */
export const LOCKED_FACE_MIN_DIALOG_ROWS = 16;

type FaceState = Pick<
  ReplState,
  "modal" | "isRunning" | "entries" | "currentAssistantText" | "thinkingText" | "lastRunEnd" | "isCompacting"
>;

/**
 * The face for `state`, or null when there is nothing to report. When several hold, the first wins: an approval
 * (the run waits on the user), a running tool, thinking, a streaming answer, waiting for the first token. The last
 * run's end stays until the next message, but not while something else is busy (`otherBusy`: a `!command`).
 */
export function runFaceOf(state: FaceState, otherBusy: boolean): RunFace | null {
  if (state.modal?.kind === "confirm") return "locked";
  if (state.isRunning) {
    if (state.entries.some((e) => e.type === "tool" && e.status === "running")) return "working";
    return state.thinkingText === null && state.currentAssistantText !== "" ? "working" : "thinking";
  }
  return otherBusy || state.isCompacting ? null : (state.lastRunEnd?.face ?? null);
}
