/**
 * contracts/projects/project-name.ts
 *
 * The port that reads, from one message the owner sent, the name of the project they want made (T-817): an
 * empty topic with nothing left to pick asks "create a project named 'x'?" with the name the model found.
 * A surface (Telegram) knows only this port; the model call lives in `app/projects/project-name-extractor.ts`.
 *
 * **The model's answer is external input**, so it is checked here: one JSON object `{ "name"?: string }`. An
 * answer that is not that object, or whose name is empty after trimming, is `none` (nothing was asked to be
 * made) — never a guess. Whether the name is allowed (characters, duplicates) is not decided here: the owner
 * command service's `createProject` judges it, the same as for `/project new`.
 */
import { Type } from "@sinclair/typebox";
import { parseJsonRecord, parserFor } from "../parse.js";

/** What one extraction found. `failed` is a call that did not answer (no model, error, time limit). */
export type ProjectNameExtraction =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "none" }
  | { readonly kind: "failed"; readonly reason: "unavailable" | "timeout" | "aborted" | "error" };

export interface ProjectNameExtractor {
  /** Never rejects: every failure is a `failed` result, so a surface can always fall back to asking. */
  extract(message: string, signal?: AbortSignal): Promise<ProjectNameExtraction>;
}

const ProjectNameAnswerSchema = Type.Object({ name: Type.Optional(Type.String()) });
const parseAnswerRecord = parserFor(ProjectNameAnswerSchema);

/**
 * Reads the model's reply. The reply may wrap the object in a code fence or a line of prose; the first `{`
 * to the last `}` is taken as the object. Anything else is `none`.
 */
export function parseProjectNameAnswer(reply: string): { readonly kind: "named"; readonly name: string } | { readonly kind: "none" } {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end < start) return { kind: "none" };
  const record = parseJsonRecord(reply.slice(start, end + 1));
  if (!record.ok) return { kind: "none" };
  const parsed = parseAnswerRecord(record.value);
  if (!parsed.ok) return { kind: "none" };
  const name = parsed.value.name?.trim() ?? "";
  return name === "" ? { kind: "none" } : { kind: "named", name };
}
