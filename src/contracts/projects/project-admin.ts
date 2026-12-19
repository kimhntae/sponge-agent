/**
 * contracts/projects/project-admin.ts
 *
 * Input contracts of the agent's project tools (T-818): `project_list`, `project_create`, `project_delete`.
 * The model's arguments are external input, so each tool parses them here before anything runs; a field the
 * schema does not name is refused rather than ignored.
 *
 * Also the port through which a channel opens a just-created project in a conversation of its own (Telegram
 * topic mode: a new topic and the project's first run there). The app only hears how that ended.
 */
import { Type } from "@sinclair/typebox";
import { MODEL_COPY } from "../model-copy/catalog.js";
import { parserFor } from "../parse.js";

export const PROJECT_LIST_TOOL_NAME = "project_list";
export const PROJECT_CREATE_TOOL_NAME = "project_create";
export const PROJECT_DELETE_TOOL_NAME = "project_delete";

/** The three tool names — the one list the trust clamp and the registry read. */
export const PROJECT_ADMIN_TOOL_NAMES = [PROJECT_LIST_TOOL_NAME, PROJECT_CREATE_TOOL_NAME, PROJECT_DELETE_TOOL_NAME] as const;

export const ProjectListInputSchema = Type.Object({}, { additionalProperties: false });

export const ProjectCreateInputSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, description: MODEL_COPY.fields.project_create.name }),
    purpose: Type.Optional(Type.String({ description: MODEL_COPY.fields.project_create.purpose })),
  },
  { additionalProperties: false },
);

export const ProjectDeleteInputSchema = Type.Object(
  { name: Type.String({ minLength: 1, description: MODEL_COPY.fields.project_delete.name }) },
  { additionalProperties: false },
);

const parseProjectListShape = parserFor(ProjectListInputSchema);
/** No arguments at all counts as the empty object: a model may send none for a tool that takes none. */
export const parseProjectListInput = (input: unknown) => parseProjectListShape(input ?? {});
export const parseProjectCreateInput = parserFor(ProjectCreateInputSchema);
export const parseProjectDeleteInput = parserFor(ProjectDeleteInputSchema);

/**
 * How opening a new project's own conversation ended. `opened`: it has its own conversation and its first run
 * started there. `off`: this conversation's channel has no such place (no topic mode), so nothing was opened.
 * `failed`: it should have been opened but could not be (the project still exists).
 */
export type ProjectOpenOutcome = "opened" | "off" | "failed";

/**
 * Opens a just-created `project` next to the conversation of `sessionKey`, running `kickoff` there first.
 * Never throws: a failure is `failed`.
 */
export type OpenCreatedProject = (sessionKey: string, project: string, kickoff: string | undefined) => Promise<ProjectOpenOutcome>;
