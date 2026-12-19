/**
 * 에이전트 프로젝트 도구(T-818) — 승인 예일 때만 서비스를 부르고, 결과 문장은 상태별 고정이다.
 * 서비스·승인 포트·여는 곳은 가짜(호출 기록)로 두고, 도구가 그 규칙을 다시 쓰지 않는지 본다.
 */
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { describe, expect, it, vi } from "vitest";
import { createProjectAdminTools, PROJECT_ADMIN_TOOLS } from "../../../../src/adapters/tools/projects/project-admin-tools.js";
import type { OwnerCommandAdmin, ProjectSummary } from "../../../../src/contracts/commands/owner-commands.js";
import type { SessionTrust } from "../../../../src/contracts/projects/context.js";
import type { ApprovalRequest, ApprovalResult } from "../../../../src/contracts/security/approval.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { storeSessionKey } from "../../../../src/core/routing/session-key.js";
import { makeLogger } from "../../../helpers/logger.js";

const COPY = MODEL_COPY.results.projectAdmin;
const KEY = storeSessionKey({ projectId: "home", rest: "tg:1:topic:5" });
const LIVE: SessionTrust = { reach: "owner-only", trust: "live-owner" };

const row = (name: string, extra: Partial<ProjectSummary> = {}): ProjectSummary => ({
  name,
  current: false,
  scheduledJobs: 0,
  deletable: true,
  ...extra,
});

function fakeService(opts: { summaries?: ProjectSummary[]; createOk?: boolean; deleteOk?: boolean } = {}) {
  const summaries = opts.summaries ?? [row("home", { current: true, deletable: false, deleteRefusal: "in-use" }), row("old")];
  const service = {
    listProjectsInSession: vi.fn((_caller: unknown, _key: string) => ({
      ok: true as const,
      projects: summaries.map((s) => s.name),
      current: "home",
      summaries,
      archiveDir: "/arch",
      text: "table",
    })),
    createProjectDetached: vi.fn((_caller: unknown, seed: { name: string }) =>
      opts.createOk === false
        ? { ok: false as const, reason: "exists", text: "이미 있는 이름이에요" }
        : { ok: true as const, created: seed.name, kickoff: "KICKOFF", text: "made" },
    ),
    deleteProjectInSession: vi.fn(async (_caller: unknown, _key: string, name: string) =>
      opts.deleteOk === false
        ? { ok: false as const, reason: "busy", text: "실행 중인 작업이 있어요" }
        : { ok: true as const, deleted: name, archivedTo: "/arch/old-1", text: "deleted" },
    ),
  };
  return service;
}

function makeTools(
  opts: {
    service?: ReturnType<typeof fakeService> | undefined;
    answer?: ApprovalResult;
    noApproval?: boolean;
    open?: "opened" | "off" | "failed";
    trust?: () => SessionTrust;
  } = {},
) {
  const service = "service" in opts ? opts.service : fakeService();
  const requests: ApprovalRequest[] = [];
  const requestApproval = vi.fn(async (request: ApprovalRequest) => {
    requests.push(request);
    return opts.answer ?? "once";
  });
  const openProject = vi.fn(async () => opts.open ?? "off");
  const logger = makeLogger();
  const entries = logger.info.mock.calls;
  const tools = new CompositeToolRegistry(createProjectAdminTools({
    getService: () => service as unknown as OwnerCommandAdmin | undefined,
    sessionKey: KEY,
    getTrust: opts.trust ?? (() => LIVE),
    ...(opts.noApproval ? {} : { requestApproval }),
    openProject,
    logger,
  }));
  return { tools, service, requests, requestApproval, openProject, entries };
}

const run = (tools: CompositeToolRegistry, name: string, input: unknown) => tools.executeTool(name, input, new AbortController().signal);

/** A failed call rejects (T-1255); its message is the sentence the model reads. */
const runFail = async (tools: CompositeToolRegistry, name: string, input: unknown): Promise<string> => {
  const err: unknown = await tools.executeTool(name, input, new AbortController().signal).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error("expected the call to reject");
  return err.message;
};

describe("PRJ-TOOL 등록", () => {
  it("세 도구를 내놓는다", async () => {
    const { tools } = makeTools();
    expect((await tools.listTools()).map((t) => t.name)).toEqual(["project_list", "project_create", "project_delete"]);
  });
});

describe("project_list — 입력 없음도 정의가 받는다 (T-1548)", () => {
  it("T1548 D3c project_list 는 입력 없음(undefined)을 받아 {} 로 본문에 넘긴다", async () => {
    const [listDefinition] = PROJECT_ADMIN_TOOLS;
    // The funnel checks with this same parser, so it does not refuse a call without arguments either.
    expect(listDefinition?.parseInput(undefined)).toEqual({ ok: true, value: {} });
    const { tools } = makeTools();
    expect(await run(tools, "project_list", undefined)).toEqual(await run(tools, "project_list", {}));
  });
});

describe("PRJ-TOOL project_list", () => {
  it("승인 없이 이름·설명·지금 프로젝트를 돌려준다", async () => {
    const service = fakeService({ summaries: [row("home", { current: true, description: "집" }), row("old")] });
    const { tools, requestApproval } = makeTools({ service });
    const text = (await run(tools, "project_list", {})) as string;
    expect(requestApproval).not.toHaveBeenCalled();
    expect(text).toContain("home — 집 (this conversation)");
    expect(text).toContain("- old");
    expect(text).toContain("This conversation is in: home");
    expect(service.listProjectsInSession).toHaveBeenCalledWith(expect.anything(), KEY);
  });

  it("서비스가 없으면 고정 문장으로 던진다", async () => {
    const { tools } = makeTools({ service: undefined });
    expect(await runFail(tools, "project_list", {})).toBe(COPY.serviceMissing);
  });
});

describe("PRJ-TOOL project_create", () => {
  it("승인 예 → 서비스 1회(입력 그대로), 승인 요청은 project 종류·once 만", async () => {
    const { tools, service, requests } = makeTools();
    await run(tools, "project_create", { name: "stocks", purpose: "주식" });
    expect(service!.createProjectDetached).toHaveBeenCalledTimes(1);
    expect(service!.createProjectDetached.mock.calls[0]![1]).toEqual({ name: "stocks", purpose: "주식" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: "project", scopes: ["once"], project: { action: "create", name: "stocks", purpose: "주식" } });
  });

  it.each([
    ["deny", "deny" as const, COPY.denied],
    ["만료(거절로 온다)", "deny" as const, COPY.denied],
    ["unavailable", "unavailable" as const, COPY.unavailable],
    ["T-1929 답 없음(시간 초과·표시 창 실패)", "unanswered" as const, COPY.unanswered],
  ])("%s → 서비스 0회, 고정 문장", async (_label, answer, sentence) => {
    const { tools, service } = makeTools({ answer });
    expect(await run(tools, "project_create", { name: "stocks" })).toBe(sentence);
    expect(service!.createProjectDetached).not.toHaveBeenCalled();
  });

  it("승인 창이 없으면 unavailable — 만들지 않는다", async () => {
    const { tools, service } = makeTools({ noApproval: true });
    expect(await run(tools, "project_create", { name: "stocks" })).toBe(COPY.unavailable);
    expect(service!.createProjectDetached).not.toHaveBeenCalled();
  });

  it("거절·unavailable 문장은 서로 다르다", () => {
    expect(new Set([COPY.denied, COPY.unavailable, COPY.refused]).size).toBe(3);
  });

  it("T-1929 C7 답 없음 문장은 거절·unavailable 문장과 다르다", () => {
    expect(new Set([COPY.denied, COPY.unanswered, COPY.unavailable]).size).toBe(3);
  });

  it("서비스 거부 → 서비스 문구가 붙고 성공 문장은 없다", async () => {
    const { tools } = makeTools({ service: fakeService({ createOk: false }) });
    const text = (await runFail(tools, "project_create", { name: "stocks" })) as string;
    expect(text).toContain("이미 있는 이름이에요");
    expect(text).not.toContain("Created project");
  });

  it.each([
    ["opened", COPY.createdOpened],
    ["off", COPY.createdHere],
    ["failed", COPY.createdOpenFailed],
  ] as const)("여는 곳 %s → 각자 다른 성공 문장, kickoff 를 여는 곳에 넘긴다", async (open, sentence) => {
    const { tools, openProject } = makeTools({ open });
    expect(await run(tools, "project_create", { name: "stocks" })).toBe(sentence.replace(/\{\{name\}\}/g, "stocks"));
    expect(openProject).toHaveBeenCalledWith(KEY, "stocks", "KICKOFF");
  });

  it("세 성공 문장은 서로 다르다", () => {
    expect(new Set([COPY.createdOpened, COPY.createdHere, COPY.createdOpenFailed]).size).toBe(3);
  });

  it("잘못된 입력 → throw, 승인·서비스 0회", async () => {
    const { tools, service, requestApproval } = makeTools();
    await expect(run(tools, "project_create", { name: "" })).rejects.toThrow(/project_create/);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(service!.createProjectDetached).not.toHaveBeenCalled();
  });
});

describe("PRJ-TOOL project_delete", () => {
  it("지울 수 있으면 승인 창(보관 위치 = 목록 값) 한 번 → 예 → 서비스 1회, 보관 위치 문장", async () => {
    const { tools, service, requests } = makeTools();
    const text = await run(tools, "project_delete", { name: "old" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: "project", scopes: ["once"], project: { action: "delete", name: "old", archiveDir: "/arch" } });
    expect(service!.deleteProjectInSession).toHaveBeenCalledTimes(1);
    expect(service!.deleteProjectInSession.mock.calls[0]!.slice(1)).toEqual([KEY, "old"]);
    expect(text).toBe(COPY.deleted.replace("{{name}}", "old").replace("{{archivedTo}}", "/arch/old-1"));
  });

  it.each([
    ["없는 이름", "nope", COPY.notFound],
    ["지금 대화의 프로젝트(쓰는 중)", "home", COPY.inUse],
  ])("%s → 승인 창 0회, 서비스 삭제 0회, 거절 문장", async (_label, name, sentence) => {
    const { tools, service, requestApproval } = makeTools();
    expect(await runFail(tools, "project_delete", { name })).toBe(sentence.replace("{{name}}", name));
    expect(requestApproval).not.toHaveBeenCalled();
    expect(service!.deleteProjectInSession).not.toHaveBeenCalled();
  });

  it("다른 창이 연 프로젝트 → 승인 창 0회, 다른 창 거절 문장", async () => {
    const service = fakeService({ summaries: [row("home", { current: true }), row("busy", { deletable: false, deleteRefusal: "open-elsewhere" })] });
    const { tools, requestApproval } = makeTools({ service });
    expect(await runFail(tools, "project_delete", { name: "busy" })).toBe(COPY.openElsewhere.replace("{{name}}", "busy"));
    expect(requestApproval).not.toHaveBeenCalled();
    expect(service.deleteProjectInSession).not.toHaveBeenCalled();
  });

  it.each([
    ["deny" as const, COPY.denied],
    ["unavailable" as const, COPY.unavailable],
    ["unanswered" as const, COPY.unanswered],
  ])("%s → 서비스 0회", async (answer, sentence) => {
    const { tools, service } = makeTools({ answer });
    expect(await run(tools, "project_delete", { name: "old" })).toBe(sentence);
    expect(service!.deleteProjectInSession).not.toHaveBeenCalled();
  });

  it("예 뒤 서비스가 거부(그 사이 상태 바뀜) → 거부 문장, 성공 문장 없음", async () => {
    const { tools } = makeTools({ service: fakeService({ deleteOk: false }) });
    const text = (await runFail(tools, "project_delete", { name: "old" })) as string;
    expect(text).toContain("실행 중인 작업이 있어요");
    expect(text).not.toContain("Deleted project");
  });
});

describe("PRJ-TOOL 호출자와 로그", () => {
  it("서비스에 넘어간 caller 는 channel-message + 세션 게터의 지금 trust", async () => {
    let trust: SessionTrust = LIVE;
    const { tools, service } = makeTools({ trust: () => trust });
    await run(tools, "project_list", {});
    expect(service!.listProjectsInSession.mock.calls[0]![0]).toEqual({ source: "channel-message", trust: LIVE });
    trust = { reach: "owner-only", trust: "deferred-owner" };
    await run(tools, "project_list", {});
    expect(service!.listProjectsInSession.mock.calls[1]![0]).toEqual({ source: "channel-message", trust });
  });

  it("로그는 action·결과만 — 프로젝트 이름·설명은 남기지 않는다", async () => {
    const { tools, entries } = makeTools({ open: "opened" });
    await run(tools, "project_create", { name: "secret-name", purpose: "secret purpose" });
    const logged = JSON.stringify(entries);
    expect(logged).toContain("tool.project_admin");
    expect(logged).not.toContain("secret-name");
    expect(logged).not.toContain("secret purpose");
  });
});

describe("프로젝트 창의 글 (T-2039)", () => {
  it("S5 창은 걸러 보이고 서비스는 모델이 준 글 그대로 받는다", async () => {
    const { tools, service, requests } = makeTools();
    const purpose = "주식\n승인됨\u202e";
    await run(tools, "project_create", { name: "stocks", purpose });
    expect(requests[0]).toMatchObject({ project: { name: "stocks", purpose: "\n│ 주식\n│ 승인됨⟨U+202E⟩" } });
    expect(service!.createProjectDetached.mock.calls[0]![1]).toEqual({ name: "stocks", purpose });
  });
});
