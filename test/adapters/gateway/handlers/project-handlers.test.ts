import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProjectHandlers } from "../../../../src/adapters/gateway/handlers/project-handlers.js";
import { answer } from "../../../../src/adapters/gateway/handlers/owner-command-result.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { ProjectRemoval } from "../../../../src/contracts/commands/owner-commands.js";
import { OwnerCommandService } from "../../../../src/app/commands/owner-command-service.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { parseProjectListArchiveDir, parseProjectListEntries } from "../../../../src/contracts/gateway/payloads.js";
import { noopRemoval, storeRemoval } from "../../../helpers/project-removal.js";

const T = ownerCommandText("ko").project;

/** 핸들러가 던진 게이트웨이 오류 — `message` 는 화면 문구, `details.reason` 은 영어 사유(T-425). */
async function gatewayErrorOf(pending: Promise<unknown>): Promise<{ code: string; message: string; details?: { reason?: string } }> {
  const error = await pending.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof Error) || !("gatewayError" in error)) throw new Error("expected a gateway error");
  return error.gatewayError as never;
}

/** 핸들러는 소유자 명령 서비스를 받는다 — 저장소·후속 처리·삭제 함수는 서비스에 준다. */
function projectHandlers(options: {
  projectStore: ProjectStore;
  logger?: InMemoryStructuredLogger;
  onProjectCreated?: (projectId: string) => void;
  removeProject?: ProjectRemoval;
  projectKickoff?: (name: string) => string;
}) {
  const { projectStore, removeProject, ...rest } = options;
  // 삭제 함수는 필수다 — 주입하지 않은 테스트는 저장소의 폴더 이동으로 위임한다(예전 기본 동작과 같다).
  return buildProjectHandlers({
    ownerCommands: new OwnerCommandService({ locale: "ko", projects: projectStore, removeProject: removeProject ?? storeRemoval(projectStore), ...rest }),
  });
}

let dataDir: string;
let store: ProjectStore;
let handlers: ReturnType<typeof buildProjectHandlers>;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-prj-rpc-"));
  store = new ProjectStore({ dataDir });
  handlers = projectHandlers({ projectStore: store });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("project.* RPC", () => {
  it("project.list — 빈 레지스트리", async () => {
    const result = (await handlers["project.list"]!({})) as Record<string, unknown>;
    expect(result["projects"]).toEqual([]);
    expect(result["current"]).toBeNull();
  });

  it("project.new → 생성 + cli:default 바인딩 + sessionKey 반환", async () => {
    const result = (await handlers["project.new"]!({ name: "stocks" })) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    expect(result["sessionKey"]).toBe("project:stocks:cli:main");
    expect(store.resolveBinding("cli:default")).toBe("stocks");
  });

  // 코드 프로젝트 모드 폐지(D-A5) — 구 클라이언트가 repoPath를 보내도 무시한다.
  it("T-A51 project.new의 repoPath 인자는 무시되고 매니페스트에 남지 않는다", async () => {
    const result = (await handlers["project.new"]!({ name: "dev", repoPath: "/r" })) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    const manifest = store.loadManifest("dev");
    expect(manifest.ok).toBe(true);
    if (manifest.ok) expect("repoPath" in manifest.value).toBe(false);
  });

  it("project.use → 바인딩 전환 왕복", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    await handlers["project.new"]!({ name: "dev" });
    const result = (await handlers["project.use"]!({ name: "stocks" })) as Record<string, unknown>;
    expect(result["sessionKey"]).toBe("project:stocks:cli:main");
    expect(store.resolveBinding("cli:default")).toBe("stocks");

    const list = (await handlers["project.list"]!({})) as Record<string, unknown>;
    expect(list["projects"]).toEqual(["dev", "stocks"]);
    expect(list["current"]).toBe("stocks");
  });

  it("project.current — 바인딩 유무", async () => {
    const empty = (await handlers["project.current"]!({})) as Record<string, unknown>;
    expect(empty["current"]).toBeNull();

    await handlers["project.new"]!({ name: "stocks" });
    const bound = (await handlers["project.current"]!({})) as Record<string, unknown>;
    expect(bound["current"]).toBe("stocks");
    expect(bound["sessionKey"]).toBe("project:stocks:cli:main");
  });

  it("project.use 미등록 프로젝트 → 검증 오류 (reason 포함)", async () => {
    const error = await gatewayErrorOf(handlers["project.use"]!({ name: "ghost" }));
    expect(error.message).toBe(T.failed(T.reasons.notFound("ghost"), T.createHint("ghost")));
    expect(error.details?.reason).toBe("project not found: ghost");
  });

  it("잘못된 이름 → 검증 오류", async () => {
    await expect(handlers["project.new"]!({ name: "한글이름" })).rejects.toThrow("valid name");
    await expect(handlers["project.use"]!({})).rejects.toThrow("valid name");
  });

  it("중복 생성 → 오류 — message 는 설정 언어 문구, details.reason 은 영어 사유 (T-440 G1)", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    const error = await gatewayErrorOf(handlers["project.new"]!({ name: "stocks" }));
    expect(error.message).toBe(T.failed(T.reasons.exists("stocks"), ""));
    expect(error.details?.reason).toBe("project already exists: stocks");
  });

  it("channelKey 가 다른 채널의 대화면 거부하고 그 바인딩은 그대로다 (명령 통합 D2ⓑ — 연결은 CLI 바인딩만 바꾼다)", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    await expect(handlers["project.new"]!({ name: "dev", channelKey: "telegram:dm:1" })).rejects.toMatchObject({
      gatewayError: { code: "FORBIDDEN" },
    });
    await expect(handlers["project.use"]!({ name: "stocks", channelKey: "telegram:dm:1" })).rejects.toMatchObject({
      gatewayError: { code: "FORBIDDEN" },
    });
    expect(store.resolveBinding("cli:default")).toBe("stocks");
    expect(store.resolveBinding("telegram:dm:1")).toBeUndefined();
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["stocks"] });
  });

  it("channelKey 가 CLI 의 다른 바인딩이면 그 바인딩만 갱신", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    await handlers["project.new"]!({ name: "dev", channelKey: "cli:other" });
    expect(store.resolveBinding("cli:default")).toBe("stocks");
    expect(store.resolveBinding("cli:other")).toBe("dev");
  });

  it("project.new 시드(tone/purpose)가 PROJECT.md에 반영되고, 옛 클라이언트의 autonomy 는 거부 없이 무시된다", async () => {
    const result = (await handlers["project.new"]!({
      name: "stocks",
      tone: "꼼꼼하게",
      purpose: "포트폴리오 관리",
      autonomy: "매수 전 확인",
    })) as Record<string, unknown>;
    expect(result["ok"]).toBe(true);
    const md = readFileSync(path.join(store.projectDir("stocks"), "PROJECT.md"), "utf-8");
    expect(md).toContain("꼼꼼하게");
    expect(md).toContain("포트폴리오 관리");
    expect(md).not.toContain("매수 전 확인");
  });

  it("T-162 project.new 응답에 첫 실행 메시지(kickoff)가 실리고 기존 필드는 그대로", async () => {
    const h = projectHandlers({ projectStore: store, projectKickoff: (name) => `KICKOFF ${name}` });
    const result = (await h["project.new"]!({ name: "crawl" })) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, current: "crawl", sessionKey: "project:crawl:cli:main", kickoff: "KICKOFF crawl" });
    expect(typeof result["text"]).toBe("string");
  });

  it("T-162 kickoff 가 조립되지 않은 서비스면 응답에 kickoff 필드가 없다", async () => {
    const result = (await handlers["project.new"]!({ name: "crawl" })) as Record<string, unknown>;
    expect(result).not.toHaveProperty("kickoff");
  });

  it("project.new 성공 시 onProjectCreated 콜백 호출 (유지보수 잡 등록)", async () => {
    const onProjectCreated = vi.fn();
    const h = projectHandlers({ projectStore: store, onProjectCreated });
    await h["project.new"]!({ name: "stocks" });
    expect(onProjectCreated).toHaveBeenCalledWith("stocks");
  });

  it("U-9: project.delete → 성공 시 {ok:true, deleted, archivedTo} 반환 + 레지스트리에서 제거", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    await handlers["project.new"]!({ name: "daily" }); // 요청 채널을 다른 프로젝트로 옮긴다 (D8)
    const result = (await handlers["project.delete"]!({ name: "stocks", confirmed: true })) as Record<string, unknown>;
    expect(result).toEqual({ ok: true, deleted: "stocks", archivedTo: expect.any(String), text: expect.any(String) });
    expect(String(result["archivedTo"]).startsWith(path.join(dataDir, "state", "archive", "stocks-"))).toBe(true);
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["daily"] });
  });

  it("U-10: project.delete — 존재하지 않는 이름 → 검증 오류", async () => {
    const error = await gatewayErrorOf(handlers["project.delete"]!({ name: "ghost" }));
    expect(error.message).toBe(T.failed(T.reasons.notFound("ghost"), ""));
    expect(error.details?.reason).toBe("project not found: ghost");
  });

  it("U-8: project.delete — 이름 형식 검증(누락·잘못된 형식)", async () => {
    await expect(handlers["project.delete"]!({})).rejects.toThrow("valid name");
    await expect(handlers["project.delete"]!({ name: "한글이름" })).rejects.toThrow("valid name");
  });

  it("H-1 주입 없이도 project.delete 는 폴더를 보관 위치로 옮긴다 — 실행 중 거부·메모리 정리는 적용되지 않는 경로 (R-11)", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    await handlers["project.new"]!({ name: "daily" });
    const result = (await handlers["project.delete"]!({ name: "stocks", confirmed: true })) as Record<string, unknown>;
    const archivedTo = String(result["archivedTo"]);
    expect(existsSync(path.join(archivedTo, "home", "PROJECT.md"))).toBe(true);
    expect(existsSync(path.join(archivedTo, "state", "project.json"))).toBe(true);
    expect(existsSync(path.join(dataDir, "projects", "stocks"))).toBe(false);
    expect(existsSync(path.join(dataDir, "state", "projects", "stocks"))).toBe(false);
  });
});

describe("project.delete — 주입·거부·로그", () => {
  const eventsOf = (logger: InMemoryStructuredLogger, prefix = "gateway.project.delete") =>
    logger.snapshot().filter((entry) => entry.event.startsWith(prefix));

  /** news 와 daily 를 만들고 요청 채널(cli:default)을 `bound` 에 묶는다. */
  function setup(bound: "news" | "daily", removeProject?: ProjectRemoval) {
    store.createProject({ name: "news", tone: "concise and natural." });
    store.createProject({ name: "daily", tone: "concise and natural." });
    store.setBinding("cli:default", bound);
    const logger = new InMemoryStructuredLogger();
    const h = projectHandlers({ projectStore: store, logger, ...(removeProject ? { removeProject } : {}) });
    return { h, logger };
  }

  it("H-2 주입한 삭제 함수가 이름으로 1회 불리고 저장소의 삭제는 직접 부르지 않는다", async () => {
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: true, archivedTo: "/archive/news-x" }));
    const direct = vi.spyOn(store, "deleteProject");
    const { h } = setup("daily", removeProject);

    const result = await h["project.delete"]!({ name: "news", confirmed: true });

    expect(removeProject).toHaveBeenCalledTimes(1);
    expect(removeProject).toHaveBeenCalledWith("news");
    expect(direct).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, deleted: "news", archivedTo: "/archive/news-x", text: expect.any(String) });
  });

  it("H-3 요청 채널이 묶인 프로젝트는 삭제를 거부하고 전환을 안내한다 (D8)", async () => {
    const removeProject = vi.fn<ProjectRemoval>(async () => ({ ok: true }));
    const direct = vi.spyOn(store, "deleteProject");
    const { h, logger } = setup("news", removeProject);

    const error = await gatewayErrorOf(h["project.delete"]!({ name: "news", confirmed: true }));
    expect(error.message).toBe(T.failed(T.reasons.inUse("news"), T.switchFirstHint));
    expect(error.details?.reason).toContain("switch to another project first");

    expect(removeProject).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
    expect(store.listProjectNames()).toEqual({ ok: true, value: ["daily", "news"] });
    expect(existsSync(path.join(dataDir, "projects", "news"))).toBe(true);
    const events = eventsOf(logger);
    expect(events.map((entry) => entry.event)).toEqual(["gateway.project.delete_refused"]);
    expect(events[0]).toMatchObject({ level: "info", reason: expect.stringContaining("news") });
    expect(events[0]).not.toHaveProperty("name");
  });

  it("H-4 주입이 없는 조립에서도 묶인 프로젝트의 삭제는 거부된다 — 하나뿐인 프로젝트여도 자동 전환·생성이 없다", async () => {
    store.createProject({ name: "news", tone: "concise and natural." });
    store.setBinding("cli:default", "news");
    const h = projectHandlers({ projectStore: store });

    const error = await gatewayErrorOf(h["project.delete"]!({ name: "news", confirmed: true }));
    expect(error.details?.reason).toContain("cannot delete the project this channel is using");

    expect(store.listProjectNames()).toEqual({ ok: true, value: ["news"] });
    expect(store.resolveBinding("cli:default")).toBe("news");
    expect(existsSync(path.join(dataDir, "state", "archive"))).toBe(false);
  });

  it("H-5 실행 중 거부는 사유를 그대로 돌려주고 delete_refused 를 남긴다 — 성공 이벤트는 없다", async () => {
    const { h, logger } = setup("daily", async () => ({ ok: false, kind: "refused", reason: "project is busy: news" }));

    await expect(h["project.delete"]!({ name: "news", confirmed: true })).rejects.toThrow("project is busy: news");

    const events = eventsOf(logger);
    expect(events.map((entry) => entry.event)).toEqual(["gateway.project.delete_refused"]);
    expect(events[0]).toMatchObject({ level: "info", reason: "project is busy: news" });
    expect(events[0]).not.toHaveProperty("name");
  });

  it("H-6 이동 실패는 사유를 그대로 돌려주고 delete_failed 를 warn 으로 남긴다 — 거부 이벤트는 없다", async () => {
    const { h, logger } = setup("daily", async () => ({ ok: false, kind: "failed", reason: "could not move: boom" }));

    await expect(h["project.delete"]!({ name: "news", confirmed: true })).rejects.toThrow("could not move: boom");

    const events = eventsOf(logger);
    expect(events.map((entry) => entry.event)).toEqual(["gateway.project.delete_failed"]);
    expect(events[0]).toMatchObject({ level: "warn", reason: "could not move: boom" });
    expect(events[0]).not.toHaveProperty("name");
  });

  it("H-7 성공하면 gateway.project.delete 가 보관 경로를 담아 1건 나온다 — 이름 칸은 없다 (T-347)", async () => {
    const { h, logger } = setup("daily");

    const result = (await h["project.delete"]!({ name: "news", confirmed: true })) as Record<string, unknown>;

    const events = eventsOf(logger);
    expect(events.map((entry) => entry.event)).toEqual(["gateway.project.delete"]);
    expect(events[0]).toMatchObject({ level: "info", archivedTo: result["archivedTo"] });
    expect(events[0]).not.toHaveProperty("name");
  });

  it("H-8 다른 채널이 그 프로젝트에 묶여 있어도 요청 채널이 아니면 삭제된다 — 그 바인딩은 지워진다", async () => {
    const { h } = setup("daily");
    store.setBinding("telegram:dm:1", "news");

    const result = (await h["project.delete"]!({ name: "news", confirmed: true })) as Record<string, unknown>;

    expect(result["ok"]).toBe(true);
    expect(store.resolveBinding("telegram:dm:1")).toBeUndefined();
    expect(store.resolveBinding("cli:default")).toBe("daily");
  });
});

describe("project.* RPC — 응답 text 는 서비스 문구 (명령 통합 D5)", () => {
  it("만들기·전환·목록·삭제의 text 가 서비스 문장과 같다", async () => {
    const T = ownerCommandText("ko").project;
    const created = (await handlers["project.new"]!({ name: "stocks" })) as Record<string, unknown>;
    expect(created["text"]).toBe(T.created("stocks", undefined));
    await handlers["project.new"]!({ name: "dev" });
    const used = (await handlers["project.use"]!({ name: "stocks" })) as Record<string, unknown>;
    expect(used["text"]).toBe(T.switched("stocks", "dev"));
    const listed = (await handlers["project.list"]!({})) as Record<string, unknown>;
    expect(String(listed["text"])).toContain("● stocks");
    const deleted = (await handlers["project.delete"]!({ name: "dev", confirmed: true })) as Record<string, unknown>;
    expect(deleted["text"]).toBe(T.deleted("dev", deleted["archivedTo"] as string | undefined));
  });

  it("C1 project.list 는 기존 projects·current·text 에 더해 entries(요약)를 싣고, 경계 파서를 통과한다 (T-334)", async () => {
    await handlers["project.new"]!({ name: "stocks" });
    await handlers["project.new"]!({ name: "dev" });
    const listed = (await handlers["project.list"]!({})) as Record<string, unknown>;
    expect(listed).toMatchObject({ projects: ["dev", "stocks"], current: "dev" });
    expect(typeof listed["text"]).toBe("string");
    const entries = parseProjectListEntries(listed["entries"]);
    expect(entries?.map((e) => [e.name, e.current, e.deletable])).toEqual([
      ["dev", true, false],
      ["stocks", false, true],
    ]);
  });

  it("T-429 S5 project.list entries 에 서비스의 deleteRefusal 이 그대로 실리고 경계 파서를 통과한다", async () => {
    store.createProject({ name: "mine", tone: "concise and natural." });
    store.createProject({ name: "theirs", tone: "concise and natural." });
    store.createProject({ name: "free", tone: "concise and natural." });
    store.setBinding("cli:default", "mine");
    const h = buildProjectHandlers({
      ownerCommands: new OwnerCommandService({
        locale: "ko",
        projects: store,
        removeProject: storeRemoval(store),
        cliWindows: { projectOf: () => undefined, openProjects: () => new Set(["theirs"]) },
      }),
    });
    const listed = (await h["project.list"]!({})) as Record<string, unknown>;
    const entries = parseProjectListEntries(listed["entries"]);
    expect(entries?.map((e) => [e.name, e.deletable, e.deleteRefusal])).toEqual([
      ["free", true, undefined],
      ["mine", false, "in-use"],
      ["theirs", false, "open-elsewhere"],
    ]);
  });

  it("C8 T-349 project.list 는 저장소의 보관 폴더를 archiveDir 로 싣고, 경계 파서를 통과한다", async () => {
    const listed = (await handlers["project.list"]!({})) as Record<string, unknown>;
    expect(listed["archiveDir"]).toBe(path.join(dataDir, "state", "archive"));
    expect(parseProjectListArchiveDir(listed)).toBe(path.join(dataDir, "state", "archive"));
  });

  it("C8 T-349 서비스 결과에 archiveDir 이 없으면(저장소가 모름) 응답에 키가 없다", async () => {
    const bare = buildProjectHandlers({
      ownerCommands: new OwnerCommandService({
        locale: "ko",
        projects: {
          listProjectNames: () => ({ ok: true as const, value: [] }),
          resolveBinding: () => undefined,
          setBinding: () => true,
          createProject: () => ({ ok: true }) as never,
          deleteProject: () => ({ ok: true, unboundKeys: [] }),
          readProjectFile: () => undefined,
        },
        removeProject: noopRemoval,
      }),
    });
    const listed = (await bare["project.list"]!({})) as Record<string, unknown>;
    expect("archiveDir" in listed).toBe(false);
    expect(listed).toMatchObject({ projects: [], current: null });
  });
});

describe("T-422 C17 project.* 의 연결 키", () => {
  it("channelKey 가 없으면 cli:default, 창 키면 그 키, 요청한 연결 id 가 호출자에 실린다", async () => {
    const service = new OwnerCommandService({ locale: "ko", projects: store, removeProject: storeRemoval(store) });
    const listProjects = vi.spyOn(service, "listProjects");
    const h = buildProjectHandlers({ ownerCommands: service });
    await h["project.list"]!({});
    await h["project.list"]!({ channelKey: "cli:w-a" }, { connection: { connId: "conn-1" } as never });
    expect(listProjects.mock.calls.map(([caller, key]) => [caller, key])).toEqual([
      [{ source: "gateway-connection" }, "cli:default"],
      [{ source: "gateway-connection", connectionId: "conn-1" }, "cli:w-a"],
    ]);
  });
});

describe("T-425 RPC 오류 — message 는 화면 문구, details.reason 은 영어 사유", () => {
  it("P2 실행 중 거부(busy run) — message 는 현지화 문구, details.reason 은 removal 의 영어 사유", async () => {
    store.createProject({ name: "news", tone: "concise and natural." });
    store.createProject({ name: "daily", tone: "concise and natural." });
    store.setBinding("cli:default", "daily");
    const english = "project is busy (a run is in progress): news — try again when it ends";
    const h = projectHandlers({ projectStore: store, removeProject: async () => ({ ok: false, kind: "refused", busy: "run", reason: english }) });
    const error = await gatewayErrorOf(h["project.delete"]!({ name: "news", confirmed: true }));
    expect(error.message).toBe(T.failed(T.reasons.busyRun("news"), ""));
    expect(error.details?.reason).toBe(english);
  });

  it("T-2058 N-1 확인 표시가 정확히 true 가 아니면 INVALID_REQUEST 로 거절하고 프로젝트가 남는다", async () => {
    store.createProject({ name: "news", tone: "concise and natural." });
    store.createProject({ name: "daily", tone: "concise and natural." });
    store.setBinding("cli:default", "daily");
    const h = projectHandlers({ projectStore: store });
    for (const params of [{ name: "news" }, { name: "news", confirmed: "true" }]) {
      const error = await gatewayErrorOf(h["project.delete"]!(params));
      expect(error.code).toBe("INVALID_REQUEST");
      expect(error.message).toBe(T.failed(T.reasons.unconfirmed("news"), ""));
      expect(error.details?.reason).toContain("project deletion was not confirmed: news");
    }
    expect(store.listProjectNames()).toMatchObject({ ok: true, value: expect.arrayContaining(["news"]) });
  });

  it("P3 영어 사유가 없는 실패는 details 없이 message 만 — 다른 owner command 의 오류 모양은 그대로", () => {
    let thrown: unknown;
    try {
      answer({ ok: false, kind: "invalid", text: "문구" });
    } catch (error) {
      thrown = error;
    }
    const built = (thrown as { gatewayError: Record<string, unknown> }).gatewayError;
    expect(built).toEqual({ code: expect.any(String), message: "문구" });
    expect("details" in built).toBe(false);
  });
});
