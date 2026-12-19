/**
 * adapters/tools/projects/project-admin-tools.ts
 *
 * `project_list`, `project_create`, `project_delete` — the agent's project tools (T-818), so "make a project
 * called x" works in a conversation instead of only through `/project new`.
 *
 * **Same service as `/project`.** Every call goes to `OwnerCommandAdmin`'s session entries, so who may act, the
 * name rules, "the project in use / open in another window cannot be deleted" and the move to the archive stay
 * in the service; this file holds none of them. The caller is the session's own trust read at call time, so the
 * service's access verdict applies once more behind the trust clamp that hides these tools from everyone but the
 * live owner (`PROJECT_ADMIN_DENY_RULES`).
 *
 * **The owner says yes first.** A create or delete opens the common approval window (kind `project`, scope `once`
 * only) and runs only on yes. A deletion the service would refuse anyway (unknown name, in use, open elsewhere) is
 * answered without a window: the list's `deletable` is the same check `deleteProject` makes first.
 *
 * **Creating moves nothing.** The new project is not bound to this conversation (its session key must not change
 * while the run answers). Where the channel can open the project in a conversation of its own (Telegram topic
 * mode) it does, and the first run starts there; elsewhere it is only created.
 *
 * **Result sentences are fixed per status**, like `distill-tool.ts`: "created" and "deleted" only after the
 * service said ok, and a refusal, a no and a missing window each read differently.
 */
import type { OwnerCommandAdmin, OwnerCommandCaller } from "../../../contracts/commands/owner-commands.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import {
  PROJECT_CREATE_TOOL_NAME,
  PROJECT_DELETE_TOOL_NAME,
  PROJECT_LIST_TOOL_NAME,
  ProjectCreateInputSchema,
  ProjectDeleteInputSchema,
  ProjectListInputSchema,
  parseProjectListInput,
  type OpenCreatedProject,
  type ProjectOpenOutcome,
} from "../../../contracts/projects/project-admin.js";
import {
  ONCE_ONLY_CHOICES,
  type ApprovalRequest,
  type ApprovalResult,
  type ProjectApprovalDetail,
} from "../../../contracts/security/approval.js";
import type { Tool, ToolDefinition, ToolSecurity } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { approvalLine, approvalValue } from "../../../core/security/approval-display.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

const COPY = MODEL_COPY.results.projectAdmin;

/** The facts the three tools share; only listing leaves nothing changed. */
const projectAdmin = (mutates: boolean): ToolSecurity => ({
  mutates,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: true,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

/** No arguments at all is read as `{}` (`parseProjectListInput`), so the funnel does not refuse a call the body accepts. */
const PROJECT_LIST_TOOL = defineTool(
  PROJECT_LIST_TOOL_NAME,
  MODEL_COPY.tools.project_list,
  ProjectListInputSchema,
  projectAdmin(false),
  parseProjectListInput,
);
const PROJECT_CREATE_TOOL = defineTool(PROJECT_CREATE_TOOL_NAME, MODEL_COPY.tools.project_create, ProjectCreateInputSchema, projectAdmin(true));
const PROJECT_DELETE_TOOL = defineTool(PROJECT_DELETE_TOOL_NAME, MODEL_COPY.tools.project_delete, ProjectDeleteInputSchema, projectAdmin(true));

export const PROJECT_ADMIN_TOOLS: readonly ToolDefinition[] = [PROJECT_LIST_TOOL, PROJECT_CREATE_TOOL, PROJECT_DELETE_TOOL];

export type RequestProjectApproval = (request: ApprovalRequest) => Promise<ApprovalResult>;

export type ProjectAdminToolOptions = {
  /**
   * The owner command service. A getter: the gateway builds it after the session executor, so it is read at call
   * time; undefined (not built yet, or an assembly without one) answers that nothing can be done.
   */
  readonly getService: () => OwnerCommandAdmin | undefined;
  /** The conversation these tools belong to; its key names the project it is in. */
  readonly sessionKey: StoreSessionKey;
  /** The session's trust now — the caller the service judges. */
  readonly getTrust: () => SessionTrust;
  /** The approval window. Absent means nothing that needs a yes can run (fail-closed). */
  readonly requestApproval?: RequestProjectApproval;
  /** Opens a created project in a conversation of its own, where the channel has one. Absent means `off`. */
  readonly openProject?: OpenCreatedProject;
  readonly logger?: StructuredLogger;
};

/**
 * Shared state and helpers of the three tools stay in one non-exported class; the exported surface
 * is the `Tool` list the factory below returns.
 */
class ProjectAdmin {
  constructor(private readonly options: ProjectAdminToolOptions) {}

  private caller(): OwnerCommandCaller {
    return { source: "channel-message", trust: this.options.getTrust() };
  }

  list(): string {
    const service = this.options.getService();
    if (!service) throw toolFailure(COPY.serviceMissing);
    const listed = service.listProjectsInSession(this.caller(), this.options.sessionKey);
    if (!listed.ok) return refusedOrFailed(listed);
    if (listed.summaries.length === 0) return COPY.listNone;
    const lines = listed.summaries.map(
      (s) => `- ${s.name}${s.description !== undefined ? ` — ${s.description}` : ""}${s.current ? " (this conversation)" : ""}`,
    );
    return [
      fillTemplate(COPY.listHeader, { count: listed.summaries.length, current: listed.current ?? COPY.currentUnknown }),
      ...lines,
    ].join("\n");
  }

  async create(input: ToolInput<typeof PROJECT_CREATE_TOOL>): Promise<string> {
    const { name, purpose } = input;
    const service = this.options.getService();
    if (!service) throw toolFailure(COPY.serviceMissing);
    const answer = await this.ask({ action: "create", name, ...(purpose !== undefined ? { purpose } : {}) });
    if (answer !== "once") return this.notAsked("create", answer);
    const created = service.createProjectDetached(this.caller(), { name, purpose });
    if (!created.ok) {
      this.log("create", "refused");
      return refusedOrFailed(created);
    }
    const opened = await this.open(created.created, created.kickoff);
    this.log("create", `created-${opened}`);
    const sentence = opened === "opened" ? COPY.createdOpened : opened === "failed" ? COPY.createdOpenFailed : COPY.createdHere;
    return fillTemplate(sentence, { name: created.created });
  }

  async delete(input: ToolInput<typeof PROJECT_DELETE_TOOL>): Promise<string> {
    const { name } = input;
    const service = this.options.getService();
    if (!service) throw toolFailure(COPY.serviceMissing);
    const caller = this.caller();
    // The list's `deletable` is the check the deletion makes first, so a refusal it already knows is answered
    // without asking the owner a question whose answer cannot matter.
    const listed = service.listProjectsInSession(caller, this.options.sessionKey);
    if (!listed.ok) return refusedOrFailed(listed);
    const row = listed.summaries.find((s) => s.name === name);
    // Never asks the service to delete here: without a yes nothing may be deleted, even if the state changed.
    if (row === undefined || !row.deletable) {
      this.log("delete", "refused");
      const reason =
        row === undefined
          ? COPY.notFound
          : row.deleteRefusal === "in-use"
            ? COPY.inUse
            : row.deleteRefusal === "open-elsewhere"
              ? COPY.openElsewhere
              : COPY.notDeletable;
      throw toolFailure(fillTemplate(reason, { name }));
    }
    const answer = await this.ask({ action: "delete", name, ...(listed.archiveDir !== undefined ? { archiveDir: listed.archiveDir } : {}) });
    if (answer !== "once") return this.notAsked("delete", answer);
    // Judged again: another window may have opened the project while the owner looked at the question.
    const removed = await service.deleteProjectInSession(this.caller(), this.options.sessionKey, name);
    if (!removed.ok) {
      this.log("delete", "refused");
      return refusedOrFailed(removed);
    }
    this.log("delete", "deleted");
    return deletedSentence(name, removed.archivedTo);
  }

  /** The window's answer, or `unavailable` when there is no window to ask through. */
  private async ask(project: ProjectApprovalDetail): Promise<ApprovalResult> {
    const request = this.options.requestApproval;
    if (!request) return "unavailable";
    return request({
      kind: "project",
      toolName: project.action === "create" ? PROJECT_CREATE_TOOL_NAME : PROJECT_DELETE_TOOL_NAME,
      mode: project.action === "create" ? "write" : "delete",
      // Shown written out (T-2039); the service gets the text as the model gave it.
      project: {
        action: project.action,
        name: approvalLine(project.name),
        ...(project.purpose !== undefined ? { purpose: approvalValue(project.purpose) } : {}),
        ...(project.archiveDir !== undefined ? { archiveDir: approvalLine(project.archiveDir) } : {}),
      },
      scopes: ONCE_ONLY_CHOICES,
    });
  }

  private notAsked(action: ProjectApprovalDetail["action"], answer: ApprovalResult): string {
    if (answer === "unavailable") {
      this.log(action, "unavailable");
      return COPY.unavailable;
    }
    // Nothing is changed either way; only the sentence says whether the user said no or nobody answered (T-1929).
    this.log(action, answer === "unanswered" ? "unanswered" : "denied");
    return answer === "unanswered" ? COPY.unanswered : COPY.denied;
  }

  private async open(project: string, kickoff: string | undefined): Promise<ProjectOpenOutcome> {
    const openProject = this.options.openProject;
    if (!openProject) return "off";
    return openProject(this.options.sessionKey, project, kickoff);
  }

  /** Action and outcome only — never the project name or its description (logs carry no project names, A-06). */
  private log(action: ProjectApprovalDetail["action"], outcome: string): void {
    this.options.logger?.info("tool.project_admin", { action, outcome });
  }
}

/**
 * A service answer that did not happen: a refusal at the trust boundary (`forbidden` — not the owner, not
 * the owner's own conversation) is returned like the funnel's policy denials; anything else (no such
 * project, in use, a name that cannot be made) is a failure and thrown (T-1255). Same sentence either way.
 */
function refusedOrFailed(result: { kind: string; text: string }): string {
  const sentence = fillTemplate(COPY.refused, { reason: result.text });
  if (result.kind === "forbidden") return sentence;
  throw toolFailure(sentence);
}

function deletedSentence(name: string, archivedTo: string | undefined): string {
  return archivedTo === undefined ? fillTemplate(COPY.deletedNoArchive, { name }) : fillTemplate(COPY.deleted, { name, archivedTo });
}

export function createProjectAdminTools(options: ProjectAdminToolOptions): Tool[] {
  const admin = new ProjectAdmin(options);
  return [
    implementTool(PROJECT_LIST_TOOL, { execute: async () => admin.list() }),
    implementTool(PROJECT_CREATE_TOOL, { execute: (input) => admin.create(input) }),
    implementTool(PROJECT_DELETE_TOOL, { execute: (input) => admin.delete(input) }),
  ];
}
