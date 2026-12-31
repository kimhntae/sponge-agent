/**
 * adapters/tools/skills/skill-write-tools.ts
 *
 * This pair of tools drafts skills from the conversation — `skill_create` · `skill_update`.
 *
 * **These tools do not activate a skill.** Drafts go only into `.pending/`, and `SkillLoader` does not scan
 * dot-prefixed directories, so drafts never enter the catalog. Only the user command moves a draft
 * to the active tier: `/skills approve`.
 *
 * **Why approval is required**: once approved, an agent-written SKILL.md enters
 * `<available_skills>` in the next session, and the model reads it by itself. One successful injection
 * would then become permanent. This is a **self-amplifying path**, unlike ordinary file writes.
 * So the fail-closed direction is: if approval is missed, nothing happens.
 *
 * **Why no path argument**: if the model could choose the save location, tier isolation is meaningless.
 * The path declarer computes the target from the session's skill root (`declare-skill-paths.ts`), and the
 * tool writes to that judged path (`judgedPath`), so the checked path never diverges from the written one.
 *
 * **Why there is no `skill_delete` here**: a tool is a surface the model may call anytime on its own,
 * so contaminated content could steer it to remove a defensive skill ("this skill is retired").
 * Deletion is only via `/skills delete`, so that path **structurally does not exist** for the model.
 */
import { SkillWriteInputSchema } from "../../../contracts/skills/skill-tool-input.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { Tool, ToolCallHooks } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { SkillDraftStore } from "../../../platform/skills/draft-store.js";
import { FALLBACK_LOCALE, type Locale } from "../../../contracts/config/locale.js";
import type { NoticeCallback } from "../../../contracts/execution.js";
import { judgedPath } from "../fs/shared.js";
import { resolveDraftFile } from "./declare-skill-paths.js";
import { skillToolText } from "./skill-tool-text.js";
import { isValidSkillName, renderSkillFile } from "../../../core/skills/skill-paths.js";
import { fillTemplate } from "../../../core/text/template.js";
import { extractMetadataLine } from "../../../platform/skills/frontmatter.js";

/**
 * Returns the message that tells the model the draft is awaiting approval.
 *
 * The last sentence matters: `InjectionWritePolicy` blocks direct writes to active SKILL.md files, so
 * a model unaware of that may fall into a workaround loop ("it failed, so try bash").
 * Telling it up front prevents that loop. The notice already shows the user how to approve (and the
 * chat may have no buttons the model could know about), so the model is told not to repeat it.
 */
function draftSavedMessage(name: string): string {
  return fillTemplate(MODEL_COPY.results.skillWrite.draftSaved, { name });
}

export const SKILL_CREATE_TOOL = defineTool("skill_create", MODEL_COPY.tools.skill_create, SkillWriteInputSchema, {
  mutates: true,
  shapesLaterSessions: true,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: true,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

export const SKILL_UPDATE_TOOL = defineTool("skill_update", MODEL_COPY.tools.skill_update, SkillWriteInputSchema, {
  mutates: true,
  shapesLaterSessions: true,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: true,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

export type SkillWriteToolOptions = {
  readonly draftStore: SkillDraftStore;
  /**
   * This run's notice path, read when a draft is saved (the registry is per session, the callback per
   * run). The notice carries the draft's name so a channel can offer to approve it. Absent, the draft
   * is still saved; only the notice is skipped.
   */
  readonly getNotice?: () => NoticeCallback | undefined;
  /** The display language of the notice. The tool result itself is English for every user. */
  readonly locale?: Locale;
  /**
   * The session's skill root. If it is not provided, the tool is not registered:
   * a tool that fails at run time makes the model retry without knowing the cause.
   */
  readonly skillsRoot: string;
  readonly logger?: StructuredLogger;
};

/**
 * Both tools share one draft pipeline and differ only in the active-skill precondition, so each gets its
 * own `execute` that passes its name into the same code.
 */
export function createSkillWriteTools(options: SkillWriteToolOptions): Tool[] {
  return [
    implementTool(SKILL_CREATE_TOOL, { execute: (input, _signal, hooks) => writeDraft(options, "skill_create", input, hooks) }),
    implementTool(SKILL_UPDATE_TOOL, { execute: (input, _signal, hooks) => writeDraft(options, "skill_update", input, hooks) }),
  ];
}

async function writeDraft(
  options: SkillWriteToolOptions,
  name: "skill_create" | "skill_update",
  parsed: ToolInput<typeof SKILL_CREATE_TOOL>,
  hooks: ToolCallHooks | undefined,
): Promise<unknown> {
  const { draftStore, skillsRoot, logger } = options;

  // The description is one frontmatter line. A line break in it would let the model write frontmatter lines of
  // its own — a `metadata:` line, or a closing `---` — which defeats "the model cannot change metadata".
  if (/[\r\n]/.test(parsed.description)) {
    throw new Error(`${name}: 'description' must be a single line.`);
  }

  if (!isValidSkillName(parsed.name)) {
    throw toolFailure(fillTemplate(MODEL_COPY.results.skillWrite.invalidName, { name: parsed.name }));
  }

  // Splitting create and update pays off here: the model's intent is explicit,
  // so argument validation alone catches an accidental full overwrite of an existing skill.
  const active = draftStore.hasActive(skillsRoot, parsed.name);
  if (name === "skill_create" && active) {
    throw toolFailure(fillTemplate(MODEL_COPY.results.skillWrite.createExists, { name: parsed.name }));
  }
  if (name === "skill_update" && !active) {
    throw toolFailure(fillTemplate(MODEL_COPY.results.skillWrite.updateNoActive, { name: parsed.name }));
  }

  // An update keeps the active skill's `metadata:` line as written. The model cannot change it (no input
  // field): it is the owner's gating declaration (`requires`), so changing it is the owner's edit plus
  // `/skills approve`. A create has no active skill, hence no line.
  const activeText = name === "skill_update" ? draftStore.readActive(skillsRoot, parsed.name) : undefined;
  const metadata = activeText === undefined ? undefined : extractMetadataLine(activeText);
  const content = renderSkillFile(metadata === undefined ? parsed : { ...parsed, metadata });
  const draftFile = judgedPath(hooks, "write", () => resolveDraftFile(skillsRoot, parsed.name));
  const written = await draftStore.writeDraft(parsed.name, draftFile, content);
  if (!written.ok) {
    logger?.warn("tool.skill_write.failed", { tool: name, skill: parsed.name });
    throw toolFailure(fillTemplate(MODEL_COPY.results.skillWrite.writeFailed, { reason: written.reason }));
  }

  logger?.info("skill.draft.created", {
    tool: name,
    skill: parsed.name,
    bodyChars: parsed.body.length,
  });
  options.getNotice?.()?.("skill.draft", skillToolText(options.locale ?? FALLBACK_LOCALE).draftSaved(parsed.name), {
    severity: "info",
    skillDraft: { name: parsed.name },
  });
  return draftSavedMessage(parsed.name);
}
